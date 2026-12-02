import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import type { CourseVideoStorage } from '../storage/course-video-gcs.storage.js';
import { processVideoToGcsHls } from '../services/local-gcs-video-processor.js';

test('selects the light lecture profile and stores only private HLS object keys', async () => {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const storage: CourseVideoStorage = {
    async createResumableUpload() { return 'http://local.invalid/upload'; },
    async getMetadata(key) { const object = objects.get(key); return { sizeBytes: object?.bytes.length ?? 0, contentType: object?.contentType ?? null, etag: null }; },
    async delete(key) { objects.delete(key); },
    readStream() { throw new Error('not used'); },
    async downloadToFile(_key, destination) { await writeFile(destination, Buffer.from('synthetic source')); },
    async uploadFromFile(key, source, contentType) { objects.set(key, { bytes: await readFile(source), contentType }); },
  };
  const commands: Array<{ binary: string; args: string[] }> = [];
  const result = await processVideoToGcsHls({
    videoId: 'c42de410-7c64-4a27-a3b7-b33b8b71f15c',
    sourceKey: 'video-courses/test/source',
    env: { VIDEO_COURSES_PROCESSOR_MODE: 'LOCAL_FFMPEG' },
    storage,
    commandRunner: async (binary, args) => {
      commands.push({ binary, args });
      if (binary === 'ffprobe') return JSON.stringify({ format: { duration: '12.2' }, streams: [
        { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 3840, height: 2160, bit_rate: '24000000' },
        { codec_type: 'audio', codec_name: 'aac', channels: 2 },
      ] });
      const segmentPath = args[args.indexOf('-hls_segment_filename') + 1]!;
      const manifestPath = args.at(-1)!;
      await writeFile(segmentPath.replace('%04d', '0000'), Buffer.from('synthetic segment'));
      await writeFile(manifestPath, '#EXTM3U\n#EXTINF:3.0,\nsegment-0000.ts\n#EXT-X-ENDLIST\n');
      return '';
    },
  });

  const ffmpeg = commands.find((command) => command.binary === 'ffmpeg')!;
  assert.ok(ffmpeg.args.includes('-crf'));
  assert.equal(ffmpeg.args[ffmpeg.args.indexOf('-crf') + 1], '20');
  assert.ok(ffmpeg.args.includes('fast'));
  assert.ok(ffmpeg.args.includes('copy'), 'already compatible AAC audio remains untouched');
  assert.ok(ffmpeg.args.some((arg) => arg.includes('min(1920,iw)') && arg.includes('min(1080,ih)')));
  assert.equal(result.outputKey, 'video-courses/c42de410-7c64-4a27-a3b7-b33b8b71f15c/hls/index.m3u8');
  assert.equal(result.durationSeconds, 13);
  assert.deepEqual([...objects.keys()].sort(), [
    'video-courses/c42de410-7c64-4a27-a3b7-b33b8b71f15c/hls/index.m3u8',
    'video-courses/c42de410-7c64-4a27-a3b7-b33b8b71f15c/hls/segment-0000.ts',
  ]);
  assert.ok([...objects.keys()].every((key) => !key.startsWith('http')));
});
