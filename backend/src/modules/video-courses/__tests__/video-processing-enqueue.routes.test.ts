import assert from 'node:assert/strict';
import Fastify from 'fastify';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const lessonId = '22222222-2222-4222-8222-222222222222';
const videoId = '44444444-4444-4444-8444-444444444444';

function harness(video: Record<string, unknown>, sizeBytes = 1024) {
  const enqueued: Array<{ videoId: string; version: number; requestId: string }> = [];
  let jobKey = 0;
  const course = { id: courseId, status: 'DRAFT', title: 'C', description: null, priceCents: 0, coverKey: null, monitorId: null, updatedAt: new Date(), teacher: { status: 'active', paymentAccounts: [] }, monitor: null, modules: [] };
  const db = {
    videoCourse: { async findFirst() { return course; } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, videos: [video] }; } },
    videoCourseVideo: { async findFirst() { return video; }, async update() { return video; } },
    videoCourseProcessingJob: { async findUnique() { return { idempotencyKey: 'pending-key' }; } },
    $transaction: async (callback: (tx: any) => Promise<unknown>) => callback({
      videoCourseVideo: { async update() { return video; } },
      videoCourseProcessingJob: { async upsert() { jobKey += 1; return { idempotencyKey: `req-${jobKey}` }; } },
    }),
  };
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  const register = app.register(videoCoursesRoutes, {
    db: db as never,
    storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'b' },
    courseVideoStorage: { async getMetadata() { return { sizeBytes, contentType: 'video/mp4', etag: 'e' }; }, async delete() { return; } },
    auth: async (request: any) => { request.user = { id: 'teacher-user', role: 'teacher' }; },
    enqueueVideo: async (input: { videoId: string; version: number; requestId: string }) => { enqueued.push(input); return true; },
  } as any);
  return { app, register, enqueued };
}

test('R1: upload concluído e retry enfileiram video-processing com a versão e uma chave nova por pedido', async () => {
  const uploading = { id: videoId, lessonId, version: 3, storageKey: 'k', contentType: 'video/mp4', sizeBytes: 1024n, uploadStatus: 'UPLOADING', processingStatus: 'NOT_QUEUED', uploadExpiresAt: new Date(Date.now() + 60_000) };
  const h = harness(uploading);
  await h.register;
  try {
    const completed = await h.app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video-uploads/${videoId}/complete` });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.deepEqual(h.enqueued, [{ videoId, version: 3, requestId: 'req-1' }]);
  } finally { await h.app.close(); }

  const failed = harness({ ...uploading, uploadStatus: 'UPLOADED', processingStatus: 'FAILED' });
  await failed.register;
  try {
    const retried = await failed.app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video/retry` });
    assert.equal(retried.statusCode, 200, retried.body);
    assert.deepEqual(failed.enqueued, [{ videoId, version: 3, requestId: 'req-1' }]);
  } finally { await failed.app.close(); }
});

test('R1: arquivo divergente não enfileira', async () => {
  const h = harness({ id: videoId, lessonId, version: 1, storageKey: 'k', contentType: 'video/mp4', sizeBytes: 1024n, uploadStatus: 'UPLOADING', processingStatus: 'NOT_QUEUED', uploadExpiresAt: new Date(Date.now() + 60_000) }, 900);
  await h.register;
  try {
    const response = await h.app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video-uploads/${videoId}/complete` });
    assert.equal(response.statusCode, 422);
    assert.deepEqual(h.enqueued, []);
  } finally { await h.app.close(); }
});

test('R1: complete repetido com vídeo ainda QUEUED reenfileira com a chave do pedido atual', async () => {
  const queued = { id: videoId, lessonId, version: 2, storageKey: 'k', contentType: 'video/mp4', sizeBytes: 1024n, uploadStatus: 'UPLOADED', processingStatus: 'QUEUED', uploadExpiresAt: new Date(Date.now() + 60_000) };
  const h = harness(queued);
  await h.register;
  try {
    const response = await h.app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video-uploads/${videoId}/complete` });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(h.enqueued, [{ videoId, version: 2, requestId: 'pending-key' }]);
  } finally { await h.app.close(); }
});
