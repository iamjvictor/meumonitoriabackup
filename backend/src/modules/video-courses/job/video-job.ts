/**
 * R3: orquestrador do Cloud Run Job `video-processor` (uma execução por chave de disparo).
 * 1. Handover do fence: troca FENCE_TOKEN (dono da tarefa) por um token próprio, só se a chave de disparo e a versão
 *    ainda forem as atuais. Execução duplicada ou antiga sai sem gravar nada.
 * 2. HLS + áudio (FFmpeg local) → status READY sob o fence. Erro → FAILED sob o fence.
 * 3. Transcrição + persistência + indexação (injetadas). Falha aqui não derruba o vídeo, que já está READY.
 * Heartbeat renova o fence; se a renovação indicar outro dono, o signal aborta e as gravações seguintes falham.
 */
import { randomUUID } from 'node:crypto';
import { assertEntityFence, FenceLostError, releaseEntityFence, renewEntityFence } from '../../../core/tasks/domain-fence.js';
import { logHeartbeatError } from '../../../core/tasks/heartbeat-log.js';

type Raw = { $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T> };
export type VideoJobDb = Raw & { $transaction<T>(fn: (tx: Raw) => Promise<T>, options?: { maxWait: number; timeout: number }): Promise<T> };

/** O padrão do Prisma (5 s) não comporta a gravação dos trechos de uma aula de horas. */
const TRANSACTION = { maxWait: 15_000, timeout: 120_000 };
const WRITE_ATTEMPTS = 5;

export type VideoJobInput = { videoId: string; version: number; dispatchKey: string; fenceToken: string; executionName?: string | null };

export type VideoJobDeps = {
  db: VideoJobDb;
  processHls: (input: { videoId: string; sourceKey: string; audioKey: string; signal: AbortSignal }) => Promise<{ outputKey: string; durationSeconds: number; audioKey: string | null }>;
  /** gs://bucket/<key> do áudio, para o Speech-to-Text ler direto do GCS. */
  audioUri: (audioKey: string) => string;
  /** Transcreve, persiste e indexa (R5–R8). Ausente = só vídeo. */
  transcribe?: (input: { videoId: string; version: number; audioUri: string | null; signal: AbortSignal; guard: <T>(effect: (tx: any) => Promise<T>) => Promise<T> }) => Promise<unknown>;
  heartbeatMs?: number;
  writeRetryMs?: number;
  newToken?: () => string;
};

export type VideoJobOutcome = { status: 'STALE' } | { status: 'READY'; transcription: 'DONE' | 'SKIPPED' | 'FAILED' } | { status: 'FAILED'; errorCode: string };

const TABLE = 'video_course_videos' as const;

export async function runVideoJob(input: VideoJobInput, deps: VideoJobDeps): Promise<VideoJobOutcome> {
  const token = (deps.newToken ?? randomUUID)();
  const [claimed] = await deps.db.$queryRawUnsafe<Array<{ storage_key: string; lesson_id: string }>>(
    `UPDATE video_course_videos SET processing_token = $1, processing_token_at = now(), processing_execution = COALESCE($6, processing_execution), updated_at = (now() AT TIME ZONE 'UTC')
     WHERE id::text = $2 AND version = $3 AND processing_token = $4 AND processing_dispatch_key = $5
     RETURNING storage_key, lesson_id::text AS lesson_id`,
    token, input.videoId, input.version, input.fenceToken, input.dispatchKey, input.executionName ?? null);
  if (!claimed) {
    console.info(JSON.stringify({ level: 'info', event: 'video_job.stale_execution', videoId: input.videoId, version: input.version }));
    return { status: 'STALE' };
  }

  const lost = new AbortController();
  const heartbeat = setInterval(() => {
    void renewEntityFence(deps.db, TABLE, input.videoId, token).then((alive) => {
      if (!alive && !lost.signal.aborted) lost.abort(new FenceLostError(TABLE, input.videoId));
    }).catch((error) => logHeartbeatError('video_job.fence_renew_failed', { videoId: input.videoId }, error));
  }, deps.heartbeatMs ?? 60_000);
  // Horas de codificação ou de transcrição não podem se perder por uma oscilação do banco. As gravações são repetíveis.
  const guard = async <T>(effect: (tx: any) => Promise<T>) => {
    for (let attempt = 1; ; attempt += 1) {
      lost.signal.throwIfAborted();
      try {
        return await deps.db.$transaction(async (tx) => { await assertEntityFence(tx, TABLE, input.videoId, token); return effect(tx); }, TRANSACTION);
      } catch (error) {
        // Queda de conexão chega como Error comum. Só não se repete o que outra tentativa não muda.
        const definitive = !(error instanceof Error) || error instanceof FenceLostError || lost.signal.aborted || error.name === 'AbortError' || error.name === 'TranscriptIndexError';
        if (attempt >= WRITE_ATTEMPTS || definitive) throw error;
        console.warn(JSON.stringify({ level: 'warn', event: 'video_job.write_retry', videoId: input.videoId, attempt, error: error.message.slice(-300) }));
        await new Promise((resolve) => setTimeout(resolve, (deps.writeRetryMs ?? 3_000) * attempt));
      }
    }
  };
  const fenced = (sql: string, ...values: unknown[]) => guard((tx: Raw) => tx.$queryRawUnsafe(sql, ...values));

  try {
    let media: Awaited<ReturnType<VideoJobDeps['processHls']>>;
    try {
      media = await deps.processHls({ videoId: input.videoId, sourceKey: claimed.storage_key, audioKey: `transcripts-audio/${input.videoId}/v${input.version}.flac`, signal: lost.signal });
    } catch (error) {
      if (error instanceof FenceLostError || lost.signal.aborted) throw lost.signal.reason ?? error;
      const errorCode = (error instanceof Error ? error.message : 'VIDEO_PROCESSOR_FAILED').split(':')[0]!.replace(/[^A-Z0-9_-]/gi, '_').slice(0, 80) || 'VIDEO_PROCESSOR_FAILED';
      await fenced(`UPDATE video_course_videos SET processing_status = 'FAILED', error_code = $2, updated_at = (now() AT TIME ZONE 'UTC') WHERE id::text = $1`, input.videoId, errorCode);
      await fenced(`UPDATE video_course_processing_jobs SET status = 'FAILED', error_code = $2, locked_at = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE video_id::text = $1`, input.videoId, errorCode);
      return { status: 'FAILED', errorCode };
    }
    await fenced(`UPDATE video_course_videos SET processing_status = 'READY', output_key = $2, error_code = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE id::text = $1`, input.videoId, media.outputKey);
    // Só a versão mais nova da aula define a duração (job atrasado de versão antiga não sobrescreve).
    await fenced(`UPDATE video_course_lessons l SET duration_seconds = $2, updated_at = (now() AT TIME ZONE 'UTC') WHERE l.id::text = $1
      AND NOT EXISTS (SELECT 1 FROM video_course_videos v WHERE v.lesson_id = l.id AND v.version > $3)`, claimed.lesson_id, media.durationSeconds, input.version);
    await fenced(`UPDATE video_course_processing_jobs SET status = 'COMPLETED', completed_at = (now() AT TIME ZONE 'UTC'), locked_at = NULL, error_code = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE video_id::text = $1`, input.videoId);

    if (!deps.transcribe) return { status: 'READY', transcription: 'SKIPPED' };
    try {
      await deps.transcribe({ videoId: input.videoId, version: input.version, audioUri: media.audioKey ? deps.audioUri(media.audioKey) : null, signal: lost.signal, guard });
      return { status: 'READY', transcription: 'DONE' };
    } catch (error) {
      if (error instanceof FenceLostError || lost.signal.aborted) throw lost.signal.reason ?? error;
      console.error(JSON.stringify({ level: 'error', event: 'video_job.transcription_failed', videoId: input.videoId, version: input.version, error: error instanceof Error ? { name: error.name, message: error.message } : String(error) }));
      return { status: 'READY', transcription: 'FAILED' };
    }
  } finally {
    clearInterval(heartbeat);
    await releaseEntityFence(deps.db, TABLE, input.videoId, token).catch(() => undefined);
  }
}

export function videoJobInputFromEnv(source: NodeJS.ProcessEnv = process.env): VideoJobInput {
  const need = (name: string) => { const value = source[name]?.trim(); if (!value) throw new Error(`${name} obrigatório no job de vídeo`); return value; };
  const version = Number(need('VIDEO_VERSION'));
  if (!Number.isInteger(version) || version < 1) throw new Error('VIDEO_VERSION inválido');
  return { videoId: need('VIDEO_ID'), version, dispatchKey: need('VIDEO_DISPATCH_KEY'), fenceToken: need('FENCE_TOKEN'), executionName: source.CLOUD_RUN_EXECUTION?.trim() || null };
}
