import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { VideoTranscriptResult } from '../types.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const migration = (name: string) => readFileSync(fileURLToPath(new URL(`../../../../../prisma/migrations/20261208000200_video_course_transcripts/${name}`, import.meta.url)), 'utf8');
const result = (text: string, model = 'long'): VideoTranscriptResult => ({ fullText: text, segments: [{ startSec: 0, endSec: 4, text }], durationSec: 4, provider: 'google-stt-v2', model, costEstimate: null });

test('video_course_transcripts: migration is idempotent and down.sql drops it; saves are unique per (video, version)', { skip: !url }, async () => {
  process.env.DATABASE_URL = url;
  const pool = new pg.Pool({ connectionString: url });
  await pool.query(migration('down.sql')); assert.equal((await pool.query("SELECT to_regclass('video_course_transcripts') AS t")).rows[0].t, null);
  await pool.query(migration('migration.sql')); await pool.query(migration('migration.sql'));
  const { prisma } = await import('../../../../lib/prisma.js');
  const { saveVideoTranscript, markVideoTranscriptProcessing, loadVideoTranscript, loadTranscriptStatuses } = await import('../transcript-repository.js');
  const id = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id } });
  const module = await prisma.videoCourseModule.create({ data: { courseId: course.id, title: 'M', position: 1 } });
  const lesson = await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'L', position: 1 } });
  const mkVideo = (version: number) => prisma.videoCourseVideo.create({ data: { lessonId: lesson.id, version, storageKey: `k-${id}-${version}`, contentType: 'video/mp4', fileName: 'a.mp4', uploadExpiresAt: new Date(Date.now() + 1e6) } });
  const video = await mkVideo(1);
  const count = async () => Number((await pool.query('SELECT count(*) FROM video_course_transcripts WHERE video_id = $1', [video.id])).rows[0].count);

  assert.deepEqual([...(await loadTranscriptStatuses(prisma, [{ id: video.id, version: 1 }])).entries()], []); // NONE = no row
  await markVideoTranscriptProcessing(prisma, { videoId: video.id, version: 1 });
  assert.equal((await loadTranscriptStatuses(prisma, [{ id: video.id, version: 1 }])).get(video.id)?.status, 'PROCESSING');

  // redelivery/reprocessing: same (video, version) many times, also concurrently -> one row
  await saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result('Aula um.') });
  await Promise.all([1, 2, 3].map(() => saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result('Aula um.') })));
  assert.equal(await count(), 1);
  assert.equal((await loadVideoTranscript(prisma, { videoId: video.id, version: 1 }))?.status, 'READY');

  // unchanged text keeps INDEXED; changed text goes back to PENDING for reindexing
  await pool.query("UPDATE video_course_transcripts SET index_status = 'INDEXED' WHERE video_id = $1", [video.id]);
  await saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result('Aula um.') });
  assert.equal((await loadVideoTranscript(prisma, { videoId: video.id, version: 1 }))?.indexStatus, 'INDEXED');
  await saveVideoTranscript(prisma, { videoId: video.id, version: 1, result: result('Aula um corrigida.') });
  const changed = await loadVideoTranscript(prisma, { videoId: video.id, version: 1 });
  assert.equal(changed?.indexStatus, 'PENDING'); assert.equal(changed?.fullText, 'Aula um corrigida.'); assert.deepEqual(changed?.segments, [{ startSec: 0, endSec: 4, text: 'Aula um corrigida.' }]);

  // a late FAILED / PROCESSING never erases READY
  assert.equal((await saveVideoTranscript(prisma, { videoId: video.id, version: 1, errorCode: 'STT_UNAVAILABLE' })).written, false);
  await markVideoTranscriptProcessing(prisma, { videoId: video.id, version: 1 });
  const stillReady = await loadVideoTranscript(prisma, { videoId: video.id, version: 1 });
  assert.equal(stillReady?.status, 'READY'); assert.equal(stillReady?.fullText, 'Aula um corrigida.'); assert.equal(await count(), 1);

  // FAILED then READY on another version; statuses are scoped to the version of the video row
  const v2 = await mkVideo(2);
  await saveVideoTranscript(prisma, { videoId: v2.id, version: 2, errorCode: 'STT_INVALID_AUDIO' });
  let statuses = await loadTranscriptStatuses(prisma, [{ id: v2.id, version: 2 }, { id: video.id, version: 1 }]);
  assert.deepEqual(statuses.get(v2.id), { status: 'FAILED', indexStatus: 'PENDING', errorCode: 'STT_INVALID_AUDIO' });
  assert.equal(statuses.get(video.id)?.status, 'READY');
  assert.equal(new Map([...(await loadTranscriptStatuses(prisma, [{ id: video.id, version: 99 }]))]).size, 0);
  await saveVideoTranscript(prisma, { videoId: v2.id, version: 2, result: result('Retry ok.') });
  statuses = await loadTranscriptStatuses(prisma, [{ id: v2.id, version: 2 }]);
  assert.deepEqual(statuses.get(v2.id), { status: 'READY', indexStatus: 'PENDING', errorCode: null });
  assert.equal(Number((await pool.query('SELECT count(*) FROM video_course_transcripts WHERE video_id = ANY($1)', [[video.id, v2.id]])).rows[0].count), 2);

  // deleting the video removes its transcript
  await prisma.videoCourseVideo.delete({ where: { id: v2.id } });
  assert.equal(Number((await pool.query('SELECT count(*) FROM video_course_transcripts WHERE video_id = $1', [v2.id])).rows[0].count), 0);
  await prisma.videoCourse.delete({ where: { id: course.id } }); await prisma.teacher.delete({ where: { id: teacher.id } });
  await pool.end(); await prisma.$disconnect();
});
