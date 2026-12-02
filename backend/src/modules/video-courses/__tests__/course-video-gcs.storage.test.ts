import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createCourseVideoGcsStorage } from '../storage/course-video-gcs.storage.js';
import { processVideoToGcsHls } from '../services/local-gcs-video-processor.js';

const emulatorReady = Boolean(process.env.STORAGE_EMULATOR_HOST && process.env.COURSE_VIDEOS_GCS_BUCKET);

test('GCS video storage fails clearly when its private bucket is not configured', async () => {
  const storage = createCourseVideoGcsStorage({});
  await assert.rejects(storage.createResumableUpload('video-courses/a/source', 'video/mp4'), /COURSE_VIDEO_STORAGE_NOT_CONFIGURED/);
});

test('GCS resumable video upload stores bytes and verifies metadata', { skip: !emulatorReady }, async () => {
  const storage = createCourseVideoGcsStorage(process.env);
  const objectKey = `video-courses/test/${randomUUID()}/source`;
  const contents = Buffer.from('synthetic-video-bytes');
  try {
    const uploadUrl = await storage.createResumableUpload(objectKey, 'video/mp4');
    const response = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: contents });
    assert.equal(response.status, 200);
    const metadata = await storage.getMetadata(objectKey);
    assert.equal(metadata.sizeBytes, contents.length);
    assert.equal(metadata.contentType, 'video/mp4');
    assert.ok(metadata.etag);
    const chunks: Buffer[] = [];
    for await (const chunk of storage.readStream(objectKey)) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(chunks), contents);
  } finally { await storage.delete(objectKey); }
});

test('local FFmpeg processor reads source from GCS and writes private HLS output to GCS', {
  skip: !emulatorReady || !process.env.VIDEO_COURSE_TEST_FIXTURE || !process.env.FFMPEG_PATH || !process.env.FFPROBE_PATH,
}, async () => {
  const storage = createCourseVideoGcsStorage(process.env);
  const videoId = randomUUID();
  const sourceKey = `video-courses/${randomUUID()}/lessons/${randomUUID()}/${videoId}/source`;
  const outputPrefix = `video-courses/${videoId}/hls/`;
  const fixture = await readFile(process.env.VIDEO_COURSE_TEST_FIXTURE!);
  const session = await storage.createResumableUpload(sourceKey, 'video/mp4');
  const upload = await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'video/mp4' }, body: fixture });
  assert.equal(upload.status, 200);
  let generatedKeys: string[] = [];
  try {
    const result = await processVideoToGcsHls({ videoId, sourceKey, storage, env: { ...process.env, VIDEO_COURSES_PROCESSOR_MODE: 'LOCAL_FFMPEG' } });
    assert.equal(result.outputKey, `${outputPrefix}index.m3u8`);
    assert.ok(result.durationSeconds > 0);
    const manifestChunks: Buffer[] = [];
    for await (const chunk of storage.readStream(result.outputKey)) manifestChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const manifest = Buffer.concat(manifestChunks).toString('utf8');
    assert.match(manifest, /#EXTM3U/);
    generatedKeys = [result.outputKey, ...manifest.split(/\r?\n/).filter((line) => /^segment-\d+\.ts$/.test(line)).map((line) => `${outputPrefix}${line}`)];
    assert.ok(generatedKeys.length > 1);
  } finally {
    await storage.delete(sourceKey);
    await Promise.all(generatedKeys.map((key) => storage.delete(key)));
  }
});
