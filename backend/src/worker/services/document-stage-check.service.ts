import { getTaskQueue, resolveTaskQueueDriver, type TaskQueue } from '../../core/tasks/index.js';
import type { DocumentProcessingStageWatchdog, ProcessingStageJob } from './document-processing-stage-watchdog.service.js';
import { STAGE_CHECK_GRACE_MS } from './document-processing-stage-watchdog.service.js';

export type StageCheckSchedule = { jobId: string; documentId: string; attempts: number; stage: string; timeoutMs: number; stageStartedAt: string; /** reagendamento: a chave inclui o novo início para não ser deduplicada pela tarefa original. */ rescheduled?: boolean; /** sufixo extra da chave (ex.: retry-<epoch>) quando o início da etapa não mudou. */ keySuffix?: string };

/** Chave estável: um check por job + tentativa + etapa (mesma chave do evento stalled). */
export function stageCheckIdempotencyKey(input: { jobId: string; attempts: number; stage: string }) {
  return `${input.jobId}:${input.attempts}:${input.stage}`;
}

/**
 * R1 — agenda a verificação da etapa para `timeoutMs + grace`. Só no driver cloudtasks; no modo legado (bullmq) é no-op
 * e o watchdog por polling continua responsável. Falha ao enfileirar nunca interrompe o processamento do documento.
 */
export async function scheduleDocumentStageCheck(
  input: StageCheckSchedule,
  deps: { queue?: TaskQueue; env?: NodeJS.ProcessEnv; graceMs?: number } = {},
): Promise<boolean> {
  const env = deps.env ?? process.env;
  if (resolveTaskQueueDriver('document-stage-check', env) !== 'cloudtasks') return false;
  const delaySeconds = Math.max(1, Math.ceil((input.timeoutMs + (deps.graceMs ?? STAGE_CHECK_GRACE_MS)) / 1000));
  try {
    await (deps.queue ?? getTaskQueue()).enqueue('document-stage-check', {
      jobId: input.jobId, documentId: input.documentId, attempts: input.attempts, stage: input.stage, stageStartedAt: input.stageStartedAt,
    }, { idempotencyKey: input.rescheduled ? `${stageCheckIdempotencyKey(input)}:${input.stageStartedAt}${input.keySuffix ? `:${input.keySuffix}` : ''}` : stageCheckIdempotencyKey(input), delaySeconds });
    return true;
  } catch (error) {
    console.warn('Falha ao agendar verificação de etapa do documento', { event: 'document_stage.check_enqueue_failed', jobId: input.jobId, stage: input.stage, errorType: error instanceof Error ? error.name : 'UnknownError' });
    return false;
  }
}

type StageCheckJob = ProcessingStageJob & { status: string };

/**
 * R2 — handler da tarefa: job ainda PROCESSING na mesma tentativa/etapa e vencido → mesmo evento/claim do watchdog (efeito único);
 * avançou/terminou → sem efeito. Se a mesma etapa foi reiniciada e ainda não venceu, reagenda para o novo prazo.
 */
export function createDocumentStageCheckHandler(deps: {
  findJob: (jobId: string) => Promise<StageCheckJob | null>;
  watchdog: Pick<DocumentProcessingStageWatchdog, 'checkJob'>;
  reschedule?: (input: StageCheckSchedule) => Promise<unknown>;
  now?: () => number;
  graceMs?: number;
}) {
  const now = deps.now ?? Date.now;
  return async (payload: { jobId: string; documentId: string; attempts: number; stage: string; stageStartedAt?: string }): Promise<{ outcome: string }> => {
    const job = await deps.findJob(payload.jobId);
    if (!job || job.status !== 'PROCESSING') return { outcome: 'advanced' };
    const outcome = await deps.watchdog.checkJob(job, { attempts: payload.attempts, stage: payload.stage });
    if (outcome === 'not_overdue' && deps.reschedule) {
      const snapshot = job.inputSnapshot && typeof job.inputSnapshot === 'object' ? job.inputSnapshot as Record<string, unknown> : {};
      const startedAt = typeof snapshot.stageStartedAt === 'string' ? snapshot.stageStartedAt : undefined;
      const timeoutMs = typeof snapshot.timeoutMs === 'number' ? snapshot.timeoutMs : undefined;
      if (startedAt && timeoutMs !== undefined) {
        const remainingMs = Date.parse(startedAt) + timeoutMs + (deps.graceMs ?? STAGE_CHECK_GRACE_MS) - now();
        await deps.reschedule({ jobId: job.id, documentId: job.documentId, attempts: job.attempts, stage: payload.stage, timeoutMs: Math.max(0, remainingMs - (deps.graceMs ?? STAGE_CHECK_GRACE_MS)), stageStartedAt: startedAt, rescheduled: true, keySuffix: startedAt === payload.stageStartedAt ? `retry-${Math.floor(now() / 1000)}` : undefined });
      }
    }
    return { outcome };
  };
}
