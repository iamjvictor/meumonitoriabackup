import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from '../storage/course-video-gcs.storage.js';
import { buildVideoEncodingPlan, videoEncodingPlanArgs } from './video-encoding-profile.js';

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
}): Promise<{ outputKey: string; durationSeconds: number; audioKey: string | null }> {
  const env = input.env ?? process.env;
  if (!input.force && env.VIDEO_COURSES_PROCESSOR_MODE !== 'LOCAL_FFMPEG') throw new Error('LOCAL_VIDEO_PROCESSOR_NOT_ENABLED');
  const storage = input.storage ?? createCourseVideoGcsStorage(env);
  const directory = await mkdtemp(join(env.VIDEO_COURSES_TEMP_DIR?.trim() || tmpdir(), 'mmia-course-video-'));
  const sourcePath = join(directory, 'source-video');
  const playlistPath = join(directory, 'index.m3u8');
  const outputPrefix = `video-courses/${input.videoId}/hls/`;
  try {
    await storage.downloadToFile(input.sourceKey, sourcePath);
    const ffprobe = env.FFPROBE_PATH?.trim() || 'ffprobe';
    const ffmpeg = env.FFMPEG_PATH?.trim() || 'ffmpeg';
    const probeResult = await (input.commandRunner ?? run)(ffprobe, [
      '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,pix_fmt,width,height,bit_rate', '-of', 'json', sourcePath,
    ]);
    let probe: { format?: { duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; pix_fmt?: string; width?: number; height?: number; bit_rate?: string }> };
    try { probe = JSON.parse(probeResult) as typeof probe; }
    catch { throw new Error('LOCAL_VIDEO_PROBE_INVALID'); }
    const duration = Number(probe.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 7200) throw new Error('LOCAL_VIDEO_DURATION_INVALID');
    const encodingPlan = buildVideoEncodingPlan(probe.streams ?? []);
    await (input.commandRunner ?? run)(ffmpeg, [
      '-nostdin', '-v', 'error', '-i', sourcePath,
      '-map', '0:v:0', '-map', '0:a:0?', ...videoEncodingPlanArgs(encodingPlan),
      '-f', 'hls', '-hls_time', '3',
      '-hls_playlist_type', 'vod', '-hls_segment_filename', join(directory, 'segment-%04d.ts'), playlistPath,
    ]);
    const names = (await readdir(directory)).filter((name) => name === 'index.m3u8' || /^segment-\d+\.ts$/.test(name));
    if (!names.includes('index.m3u8') || names.length < 2) throw new Error('LOCAL_VIDEO_HLS_OUTPUT_INVALID');
    for (const name of names) {
      await storage.uploadFromFile(
        `${outputPrefix}${name}`,
        join(directory, name),
        name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
      );
    }
    let audioKey: string | null = null;
    if (input.audioKey && (probe.streams ?? []).some((stream) => stream.codec_type === 'audio')) {
      const audioPath = join(directory, 'audio.flac');
      await (input.commandRunner ?? run)(ffmpeg, ['-nostdin', '-v', 'error', '-i', sourcePath, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'flac', audioPath]);
      await storage.uploadFromFile(input.audioKey, audioPath, 'audio/flac');
      audioKey = input.audioKey;
    }
    return { outputKey: `${outputPrefix}index.m3u8`, durationSeconds: Math.max(1, Math.ceil(duration)), audioKey };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
