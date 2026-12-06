import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { FakeCourseVideoStorage } from './helpers/fake-course-video-storage.js';
import { generateShortVideoFixture, probeVideoDuration } from './helpers/video-fixture.js';

test('fixture sintética curta tem vídeo com áudio e duração de 2–3 s (requer ffmpeg/ffprobe)', { skip: !spawnSync('ffmpeg', ['-version']).status || !spawnSync('ffprobe', ['-version']).status ? 'ffmpeg e/ou ffprobe não estão instalados; fixture não gerada' : false }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'video-fixture-'));
  try {
    const file = await generateShortVideoFixture(directory);
    const duration = await probeVideoDuration(file);
    assert.ok(duration >= 2 && duration <= 3, `duração esperada 2–3s, recebida ${duration}`);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.match(probe.stdout, /video/);
    assert.match(probe.stdout, /audio/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('fake GCS stores, reads, reports metadata and deletes objects', async () => {
  const storage = new FakeCourseVideoStorage();
  storage.seed('input/clip.mp4', Buffer.from('fixture'));
  assert.deepEqual(await storage.getMetadata('input/clip.mp4'), { sizeBytes: 7, contentType: 'video/mp4', etag: 'fake-7' });
  const chunks: Buffer[] = [];
  for await (const chunk of storage.readStream('input/clip.mp4')) chunks.push(Buffer.from(chunk));
  assert.equal(Buffer.concat(chunks).toString(), 'fixture');
  await storage.delete('input/clip.mp4');
  await assert.rejects(storage.getMetadata('input/clip.mp4'), /FAKE_GCS_NOT_FOUND/);
});
