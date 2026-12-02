import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';

test('teacher material API round-trips a private object through the isolated GCS emulator', {
  skip: !process.env.STORAGE_EMULATOR_HOST || !process.env.COURSE_MATERIALS_GCS_BUCKET,
}, async () => {
  const rows: Array<Record<string, any>> = [];
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseMaterial: {
      async findMany() { return [...rows]; },
      async create({ data }: any) {
        const row = { id: randomUUID(), ...data, createdAt: new Date() };
        rows.unshift(row);
        return row;
      },
      async findFirst({ where }: any) { return rows.find((row) => row.id === where.id && row.courseId === where.courseId) ?? null; },
      async delete({ where }: any) {
        const index = rows.findIndex((row) => row.id === where.id);
        const [removed] = rows.splice(index, 1);
        return removed;
      },
    },
  };
  const app = Fastify({ bodyLimit: 10 * 1024 * 1024 });
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024, files: 1 } });
  await app.register(videoCoursesRoutes, {
    db: db as never,
    prefix: '/api/v1/teachers/me/courses',
    auth: async (request: any) => { request.user = { id: 'teacher-user', role: 'teacher' }; },
  } as any);

  try {
    const boundary = 'gcs-emulator-boundary';
    const fileContents = Buffer.concat([
      Buffer.from('%PDF-1.4\nsynthetic course handout\n'),
      Buffer.alloc(10 * 1024 * 1024 + 1),
    ]);
    const header = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="title"',
      '',
      'Apostila',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="apostila.pdf"',
      'Content-Type: application/pdf',
      '',
      '',
    ].join('\r\n');
    const payload = Buffer.concat([
      Buffer.from(header),
      fileContents,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/v1/teachers/me/courses/${courseId}/materials`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    assert.equal(uploaded.statusCode, 201, uploaded.body);
    assert.equal(uploaded.json().data.sizeBytes, fileContents.length);
    assert.equal('storageKey' in uploaded.json().data, false);

    const downloaded = await app.inject({ method: 'GET', url: uploaded.json().data.downloadUrl });
    assert.equal(downloaded.statusCode, 200, downloaded.body);
    assert.deepEqual(downloaded.rawPayload, fileContents);
    assert.equal(downloaded.headers['cache-control'], 'private, no-store');

    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/teachers/me/courses/${courseId}/materials/${uploaded.json().data.id}` });
    assert.equal(removed.statusCode, 204);
    const missing = await app.inject({ method: 'GET', url: uploaded.json().data.downloadUrl });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});
