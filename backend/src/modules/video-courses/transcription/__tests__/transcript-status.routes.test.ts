import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../../core/errors/error-handler.js';
import { videoCoursesRoutes } from '../../video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111'; const lessonA = '22222222-2222-4222-8222-222222222221'; const lessonB = '22222222-2222-4222-8222-222222222222'; const lessonC = '22222222-2222-4222-8222-222222222223';
const videoA = '44444444-4444-4444-8444-444444444441'; const videoB = '44444444-4444-4444-8444-444444444442';

function course() {
  const video = (id: string, version: number) => ({ id, version, processingStatus: 'READY', uploadStatus: 'UPLOADED', fileName: 'a.mp4', sizeBytes: 10n, uploadExpiresAt: new Date(Date.now() + 1e6) });
  return { id: courseId, teacherId: 't', title: 'Curso', description: '', coverKey: null, monitorId: null, priceCents: 1000, status: 'DRAFT', updatedAt: new Date(),
    modules: [{ id: 'm', title: 'M', position: 1, parentId: null, lessons: [
      { id: lessonA, title: 'A', position: 1, durationSeconds: 1, videos: [video(videoA, 1)] },
      { id: lessonB, title: 'B', position: 2, durationSeconds: 1, videos: [video(videoB, 2)] },
      { id: lessonC, title: 'C', position: 3, durationSeconds: 1, videos: [] },
    ] }] };
}

async function get(db: Record<string, unknown>) {
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(videoCoursesRoutes, { db: db as never, storageEnv: {}, auth: async (request: any) => { request.user = { id: 'u', role: 'teacher' }; } });
  try { const response = await app.inject({ method: 'GET', url: `/${courseId}` }); return { status: response.statusCode, lessons: response.json().data?.modules?.[0]?.lessons as Array<{ id: string; video: { transcript: unknown } }> }; }
  finally { await app.close(); }
}

test('teacher API exposes transcript status per lesson video (NONE/PROCESSING/READY/FAILED), scoped to the video version', async () => {
  const rows = [
    { video_id: videoA, version: 1, status: 'READY', index_status: 'INDEXED', error_code: null },
    { video_id: videoB, version: 1, status: 'FAILED', index_status: 'PENDING', error_code: 'STT_INVALID_AUDIO' }, // stale version of videoB (v2 now): must not leak
  ];
  const { status, lessons } = await get({ videoCourse: { findFirst: async () => course() }, $queryRaw: async () => rows });
  assert.equal(status, 200);
  const byId = Object.fromEntries(lessons.map((lesson) => [lesson.id, lesson.video.transcript]));
  assert.deepEqual(byId[lessonA], { status: 'READY', indexStatus: 'INDEXED', errorCode: null });
  assert.deepEqual(byId[lessonB], { status: 'NONE', indexStatus: null, errorCode: null });
  assert.deepEqual(byId[lessonC], { status: 'NONE', indexStatus: null, errorCode: null });

  const processing = await get({ videoCourse: { findFirst: async () => course() }, $queryRaw: async () => [{ video_id: videoB, version: 2, status: 'PROCESSING', index_status: 'PENDING', error_code: null }] });
  assert.deepEqual(processing.lessons[1]!.video.transcript, { status: 'PROCESSING', indexStatus: 'PENDING', errorCode: null });
  const failed = await get({ videoCourse: { findFirst: async () => course() }, $queryRaw: async () => [{ video_id: videoB, version: 2, status: 'FAILED', index_status: 'PENDING', error_code: 'STT_QUOTA_EXCEEDED' }] });
  assert.deepEqual(failed.lessons[1]!.video.transcript, { status: 'FAILED', indexStatus: 'PENDING', errorCode: 'STT_QUOTA_EXCEEDED' });
});

test('course page still loads, with NONE, when the transcript table is unavailable', async () => {
  const { status, lessons } = await get({ videoCourse: { findFirst: async () => course() }, $queryRaw: async () => { throw new Error('relation "video_course_transcripts" does not exist'); } });
  assert.equal(status, 200); assert.deepEqual(lessons[0]!.video.transcript, { status: 'NONE', indexStatus: null, errorCode: null });
});
