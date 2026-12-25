import { access, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from '../storage/course-video-gcs.storage.js';
import { createR2VideoDeliveryFromEnv, type VideoDelivery } from '../storage/r2-video-delivery.js';
import { assertProbedVideo, HLS_LADDER, HLS_MASTER_PLAYLIST, hlsLadderArgs } from './video-encoding-profile.js';

type CommandRunner = (binary: string, args: string[], signal?: AbortSignal) => Promise<string>;

function run(binary: string, args: string[], signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], killSignal: 'SIGKILL', ...(signal ? { signal } : {}) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`LOCAL_VIDEO_PROCESSOR_EXIT_${code}:${stderr}`)));
  });
}

/** 12 h: cobre live e aulão. O limite evita só fonte corrompida ou envio por engano. */
export const VIDEO_MAX_DURATION_SECONDS = 12 * 60 * 60;
const PUBLISH_CONCURRENCY = 6;
const PUBLISH_ATTEMPTS = 4;
const DRAIN_INTERVAL_MS = 5_000;
/** Cerca de 1 h de aula à espera de envio: absorve uma queda do armazenamento sem encher a memória do job (4 GiB). */
const MAX_BACKLOG_BYTES = 1_000_000_000;

/** Um envio pendurado não pode segurar a fila de segmentos enquanto a codificação enche a memória. */
const SEGMENT_PUBLISH_TIMEOUT_MS = 120_000;
async function withDeadline(action: Promise<unknown>, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([action, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('VIDEO_SEGMENT_PUBLISH_TIMEOUT')), timeoutMs); })]);
  } finally { clearTimeout(timer); }
}

async function withRetry(action: () => Promise<unknown>, delayMs = 1_000, signal?: AbortSignal) {
  for (let attempt = 1; ; attempt += 1) {
    // Sem a posse da tarefa, outro job pode estar gravando os mesmos arquivos.
    signal?.throwIfAborted();
    try { await action(); return; } catch (error) {
      if (attempt >= PUBLISH_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}

/** Bucket montado como pasta (Cloud Run): o FFmpeg lê a fonte aos poucos, sem baixar gigabytes para a memória do job. */
async function mountedSource(env: Record<string, string | undefined>, sourceKey: string): Promise<string | null> {
  const mount = env.VIDEO_SOURCE_MOUNT_DIR?.trim();
  if (!mount) return null;
  if (sourceKey.startsWith('/') || sourceKey.split('/').includes('..')) throw new Error('LOCAL_VIDEO_SOURCE_INVALID');
  const path = join(mount, sourceKey);
  // Nunca cai para o download: um arquivo de 10 GB não cabe na memória do job.
  try { await access(path); return path; } catch { throw new Error('VIDEO_SOURCE_NOT_MOUNTED'); }
}

export async function processVideoToGcsHls(input: {
  videoId: string;
  sourceKey: string;
  env?: Record<string, string | undefined>;
  storage?: CourseVideoStorage;
  commandRunner?: CommandRunner;
  /** Job de vídeo: também extrai áudio mono 16 kHz FLAC para transcrição e grava nesta chave (sem novo download). */
  audioKey?: string;
  /** Ignora VIDEO_COURSES_PROCESSOR_MODE (o Cloud Run Job sempre usa FFmpeg local). */
  force?: boolean;
  /** Fence perdido ou cancelamento: interrompe a codificação. */
  signal?: AbortSignal;
  /** Teto de segmentos à espera de envio; acima dele a codificação para. */
  maxBacklogBytes?: number;
  drainIntervalMs?: number;
  publishRetryMs?: number;
  publishTimeoutMs?: number;
  /** Entrega pelo R2; padrão = R2_* do env (null = só GCS, reprodução pelo proxy da API). */
  delivery?: VideoDelivery | null;
}): Promise<{ outputKey: string; durationSeconds: number; audioKey: string | null }> {
  const env = input.env ?? process.env;
  if (!input.force && env.VIDEO_COURSES_PROCESSOR_MODE !== 'LOCAL_FFMPEG') throw new Error('LOCAL_VIDEO_PROCESSOR_NOT_ENABLED');
  const storage = input.storage ?? createCourseVideoGcsStorage(env);
  const directory = await mkdtemp(join(env.VIDEO_COURSES_TEMP_DIR?.trim() || tmpdir(), 'mmia-course-video-'));
  const hlsDir = join(directory, 'hls');
  const outputPrefix = `video-courses/${input.videoId}/hls/`;
  try {
    const delivery = input.delivery !== undefined ? input.delivery : createR2VideoDeliveryFromEnv(env);
    const mounted = await mountedSource(env, input.sourceKey);
    const sourcePath = mounted ?? join(directory, 'source-video');
    if (!mounted) await storage.downloadToFile(input.sourceKey, sourcePath);
    const ffprobe = env.FFPROBE_PATH?.trim() || 'ffprobe';
    const ffmpeg = env.FFMPEG_PATH?.trim() || 'ffmpeg';
    const startedAt = Date.now();
    const probeResult = await (input.commandRunner ?? run)(ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,pix_fmt,width,height,bit_rate', '-of', 'json', sourcePath,
    ]);
    let probe: { format?: { duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; width?: number; height?: number; bit_rate?: string }> };
    try { probe = JSON.parse(probeResult) as typeof probe; }
    catch { throw new Error('LOCAL_VIDEO_PROBE_INVALID'); }
    const duration = Number(probe.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('LOCAL_VIDEO_DURATION_INVALID');
    if (duration > VIDEO_MAX_DURATION_SECONDS) throw new Error('VIDEO_TOO_LONG');
    const source = assertProbedVideo(probe.streams ?? []);
    for (const rendition of HLS_LADDER) await mkdir(join(hlsDir, rendition.name), { recursive: true });
    const contentType = (name: string) => name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
    // GCS continua como origem e fallback (proxy); o R2 recebe a mesma árvore para a entrega direta dos segmentos.
    const deadline = input.publishTimeoutMs ?? SEGMENT_PUBLISH_TIMEOUT_MS;
    const publish = async (name: string) => {
      await withRetry(() => withDeadline(storage.uploadFromFile(`${outputPrefix}${name}`, join(hlsDir, name), contentType(name)), deadline), input.publishRetryMs, input.signal);
      if (delivery) await withRetry(() => withDeadline(delivery.publishFile(`${outputPrefix}${name}`, join(hlsDir, name), contentType(name)), deadline), input.publishRetryMs, input.signal);
    };
    const bytesByRendition: Record<string, number> = Object.fromEntries(HLS_LADDER.map(({ name }) => [name, 0]));
    const segmentsByRendition: Record<string, number> = Object.fromEntries(HLS_LADDER.map(({ name }) => [name, 0]));
    /** Envia e apaga os segmentos prontos. O disco do job é memória: aula longa não pode ficar inteira nele. */
    const drainSegments = async (finished: boolean) => {
      const ready: Array<{ rendition: string; name: string }> = [];
      for (const { name: rendition } of HLS_LADDER) {
        const names = (await readdir(join(hlsDir, rendition))).filter((name) => /^segment-\d+\.ts$/.test(name))
          .sort((left, right) => Number(left.match(/\d+/)![0]) - Number(right.match(/\d+/)![0]));
        // Durante a codificação o último segmento ainda está sendo escrito.
        ready.push(...(finished ? names : names.slice(0, -1)).map((name) => ({ rendition, name })));
      }
      let next = 0;
      const lane = async () => {
        while (next < ready.length) {
          const { rendition, name } = ready[next++]!;
          const path = join(hlsDir, rendition, name);
          const { size } = await stat(path);
          await publish(`${rendition}/${name}`);
          bytesByRendition[rendition]! += size;
          segmentsByRendition[rendition]! += 1;
          await rm(path);
        }
      };
      const lanes = await Promise.allSettled(Array.from({ length: PUBLISH_CONCURRENCY }, lane));
      const broken = lanes.find((item): item is PromiseRejectedResult => item.status === 'rejected');
      if (broken) throw broken.reason;
    };
    const audioPath = input.audioKey && source.hasAudio ? join(directory, 'audio.flac') : undefined;
    const backlogBytes = async () => {
      let total = 0;
      for (const { name } of HLS_LADDER) for (const file of await readdir(join(hlsDir, name))) total += (await stat(join(hlsDir, name, file)).catch(() => ({ size: 0 }))).size;
      return total;
    };
    const encoded = new AbortController();
    const stopEncoder = new AbortController();
    const encoderSignal = input.signal ? AbortSignal.any([input.signal, stopEncoder.signal]) : stopEncoder.signal;
    let drainError: unknown;
    let lastPublishError: unknown;
    const draining = (async () => {
      while (!encoded.signal.aborted) {
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); encoded.signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, input.drainIntervalMs ?? DRAIN_INTERVAL_MS);
          encoded.signal.addEventListener('abort', done, { once: true });
        });
        if (encoded.signal.aborted) break;
        try { await drainSegments(false); } catch (error) {
          // O segmento que falhou continua no disco e volta no próximo ciclo; o vigia abaixo desiste se o acúmulo ameaçar a memória.
          lastPublishError = error;
          console.warn(JSON.stringify({ level: 'warn', event: 'video.segment_publish_retry', videoId: input.videoId, error: error instanceof Error ? error.message.slice(0, 200) : String(error) }));
        }
      }
    })();
    // Vigia próprio: vale também para envio lento ou pendurado, que não gera erro.
    const watchdog = setInterval(() => {
      void backlogBytes().then((bytes) => {
        if (drainError || encoded.signal.aborted || bytes <= (input.maxBacklogBytes ?? MAX_BACKLOG_BYTES)) return;
        drainError = lastPublishError ?? new Error('VIDEO_SEGMENT_BACKLOG');
        stopEncoder.abort(drainError);
      }).catch(() => undefined);
    }, input.drainIntervalMs ?? DRAIN_INTERVAL_MS);
    try {
      await (input.commandRunner ?? run)(ffmpeg, hlsLadderArgs({ sourcePath, outputDir: hlsDir, hasAudio: source.hasAudio, ...(audioPath ? { audioPath } : {}) }), encoderSignal);
    } catch (error) {
      input.signal?.throwIfAborted();
      throw drainError ?? error;
    } finally {
      clearInterval(watchdog);
      encoded.abort();
      await draining;
    }
    if (drainError) throw drainError;
    await drainSegments(true);
    if (!(await readdir(hlsDir)).includes(HLS_MASTER_PLAYLIST)) throw new Error('LOCAL_VIDEO_HLS_OUTPUT_INVALID');
    for (const { name } of HLS_LADDER) {
      if (segmentsByRendition[name]! < 1 || !(await readdir(join(hlsDir, name))).includes('index.m3u8')) throw new Error('LOCAL_VIDEO_HLS_OUTPUT_INVALID');
    }
    // As playlists vão por último: quando existem, todos os segmentos que elas citam já foram gravados.
    for (const { name } of HLS_LADDER) await publish(`${name}/index.m3u8`);
    await publish(HLS_MASTER_PLAYLIST);
    console.info(JSON.stringify({
      level: 'info', event: 'video.hls_encoded', videoId: input.videoId, durationSeconds: Math.ceil(duration),
      source: { width: source.width, height: source.height, hasAudio: source.hasAudio, mounted: Boolean(mounted) },
      renditions: HLS_LADDER.map((rendition) => ({ name: rendition.name, bytes: bytesByRendition[rendition.name],
        kbps: Math.round((bytesByRendition[rendition.name]! * 8) / duration / 1000) })),
      segments: segmentsByRendition, delivery: delivery?.provider ?? 'gcs-proxy', encodeMs: Date.now() - startedAt,
    }));
    let audioKey: string | null = null;
    if (audioPath && input.audioKey) {
      const key = input.audioKey;
      await withRetry(() => withDeadline(storage.uploadFromFile(key, audioPath, 'audio/flac'), 15 * 60_000), undefined, input.signal);
      audioKey = key;
    }
    input.signal?.throwIfAborted();
    return { outputKey: `${outputPrefix}${HLS_MASTER_PLAYLIST}`, durationSeconds: Math.max(1, Math.ceil(duration)), audioKey };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
