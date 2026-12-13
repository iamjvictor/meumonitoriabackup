import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from '../storage/course-video-gcs.storage.js';
import { createR2VideoDeliveryFromEnv, type VideoDelivery } from '../storage/r2-video-delivery.js';
import { assertProbedVideo, HLS_LADDER, HLS_MASTER_PLAYLIST, hlsLadderArgs } from './video-encoding-profile.js';

type CommandRunner = (binary: string, args: string[]) => Promise<string>;

function run(binary: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(`LOCAL_VIDEO_PROCESSOR_EXIT_${code}:${stderr}`)));
  });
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
  /** Entrega pelo R2; padrão = R2_* do env (null = só GCS, reprodução pelo proxy da API). */
  delivery?: VideoDelivery | null;
}): Promise<{ outputKey: string; durationSeconds: number; audioKey: string | null }> {
  const env = input.env ?? process.env;
  if (!input.force && env.VIDEO_COURSES_PROCESSOR_MODE !== 'LOCAL_FFMPEG') throw new Error('LOCAL_VIDEO_PROCESSOR_NOT_ENABLED');
  const storage = input.storage ?? createCourseVideoGcsStorage(env);
  const directory = await mkdtemp(join(env.VIDEO_COURSES_TEMP_DIR?.trim() || tmpdir(), 'mmia-course-video-'));
  const sourcePath = join(directory, 'source-video');
  const hlsDir = join(directory, 'hls');
  const outputPrefix = `video-courses/${input.videoId}/hls/`;
  try {
    const delivery = input.delivery !== undefined ? input.delivery : createR2VideoDeliveryFromEnv(env);
    await storage.downloadToFile(input.sourceKey, sourcePath);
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
    if (!Number.isFinite(duration) || duration <= 0 || duration > 7200) throw new Error('LOCAL_VIDEO_DURATION_INVALID');
    const source = assertProbedVideo(probe.streams ?? []);
    for (const rendition of HLS_LADDER) await mkdir(join(hlsDir, rendition.name), { recursive: true });
    await (input.commandRunner ?? run)(ffmpeg, hlsLadderArgs({ sourcePath, outputDir: hlsDir, hasAudio: source.hasAudio }));
    const files: string[] = [];
    if ((await readdir(hlsDir)).includes(HLS_MASTER_PLAYLIST)) files.push(HLS_MASTER_PLAYLIST);
    const bytesByRendition: Record<string, number> = {};
    for (const rendition of HLS_LADDER) {
      const names = (await readdir(join(hlsDir, rendition.name))).filter((name) => name === 'index.m3u8' || /^segment-\d+\.ts$/.test(name)).sort();
      if (!names.includes('index.m3u8') || names.length < 2) throw new Error('LOCAL_VIDEO_HLS_OUTPUT_INVALID');
      bytesByRendition[rendition.name] = 0;
      for (const name of names) {
        files.push(`${rendition.name}/${name}`);
        bytesByRendition[rendition.name]! += (await stat(join(hlsDir, rendition.name, name))).size;
      }
    }
    if (files[0] !== HLS_MASTER_PLAYLIST) throw new Error('LOCAL_VIDEO_HLS_OUTPUT_INVALID');
    const contentType = (name: string) => name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
    // GCS continua como origem e fallback (proxy); o R2 recebe a mesma árvore para a entrega direta dos segmentos.
    for (const name of files) await storage.uploadFromFile(`${outputPrefix}${name}`, join(hlsDir, name), contentType(name));
    if (delivery) for (const name of files) await delivery.publishFile(`${outputPrefix}${name}`, join(hlsDir, name), contentType(name));
    console.info(JSON.stringify({
      level: 'info', event: 'video.hls_encoded', videoId: input.videoId, durationSeconds: Math.ceil(duration),
      source: { width: source.width, height: source.height, hasAudio: source.hasAudio },
      renditions: HLS_LADDER.map((rendition) => ({ name: rendition.name, bytes: bytesByRendition[rendition.name],
        kbps: Math.round((bytesByRendition[rendition.name]! * 8) / duration / 1000) })),
      files: files.length, delivery: delivery?.provider ?? 'gcs-proxy', encodeMs: Date.now() - startedAt,
    }));
    let audioKey: string | null = null;
    if (input.audioKey && (probe.streams ?? []).some((stream) => stream.codec_type === 'audio')) {
      const audioPath = join(directory, 'audio.flac');
      await (input.commandRunner ?? run)(ffmpeg, ['-nostdin', '-v', 'error', '-i', sourcePath, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'flac', audioPath]);
      await storage.uploadFromFile(input.audioKey, audioPath, 'audio/flac');
      audioKey = input.audioKey;
    }
    return { outputKey: `${outputPrefix}${HLS_MASTER_PLAYLIST}`, durationSeconds: Math.max(1, Math.ceil(duration)), audioKey };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
