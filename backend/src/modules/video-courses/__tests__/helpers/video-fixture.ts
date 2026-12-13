import { spawn } from 'node:child_process';
import path from 'node:path';

function run(binary: string, args: string[]) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${binary} exited ${code}: ${stderr}`)));
  });
}

export async function generateShortVideoFixture(directory: string, ffmpeg = 'ffmpeg', size = '320x240'): Promise<string> {
  const output = path.join(directory, `short-video-fixture-${size}.mp4`);
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=24`,
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100',
    '-t', '2.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', output,
  ]);
  return output;
}

export async function probeVideoDuration(file: string, ffprobe = 'ffprobe'): Promise<number> {
  const { stdout } = await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file]);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration)) throw new Error('FFPROBE_DURATION_INVALID');
  return duration;
}
