import assert from 'node:assert/strict';
import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { studentVideoCoursesRoutes } from '../student-video-courses.routes.js';
import { InMemoryLessonProgressStore } from '../progress/lesson-progress.store.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const materialId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';
const at = new Date('2026-11-26T12:00:00.000Z');
const material = {
  id: materialId,
  courseId,
  title: 'Apostila',
  fileName: 'apostila.pdf',
  mimeType: 'application/pdf',
  kind: 'PDF',
  sizeBytes: 14,
  storageKey: `video-courses/${courseId}/materials/${materialId}.pdf`,
  createdAt: at,
};

function multipartBody(fileName: string, mimeType: string, bytes: Buffer, title = 'Apostila') {
  const boundary = 'course-material-boundary';
  const prefix = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n${title}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
  );
  const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { boundary, payload: Buffer.concat([prefix, bytes, suffix]) };
}

function setupTeacher(db: Record<string, any>, storage: Record<string, any>) {
  const app = Fastify({ bodyLimit: 52 * 1024 * 1024 });
  app.setErrorHandler(createErrorHandler(() => undefined));
  const register = Promise.all([
    app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024, files: 1 } }),
    app.register(videoCoursesRoutes, {
      db: db as never,
      courseMaterialStorage: storage,
      publicApiUrl: 'http://127.0.0.1:53010',
      auth: async (request: any) => { request.user = { id: 'teacher-user', role: 'teacher' }; },
    } as any),
  ]);
  return { app, register };
}

function setupStudent(db: Record<string, any>, storage: Record<string, any>, user = { id: 'student-user', role: 'student' }) {
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  const register = app.register(studentVideoCoursesRoutes, {
    progressStore: new InMemoryLessonProgressStore(),
    db: db as never,
    courseMaterialStorage: storage,
    publicApiUrl: 'http://127.0.0.1:53010',
    auth: async (request: any) => { request.user = user; },
  } as any);
  return { app, register };
}

test('teacher lists, uploads and removes materials only in an owned video course', async () => {
  const calls: string[] = [];
  const db = {
    videoCourse: { async findFirst(args: any) { return args.where.teacher.userId === 'teacher-user' ? { id: courseId, status: 'DRAFT' } : null; } },
    videoCourseMaterial: {
      async findMany() { return [material]; },
      async create({ data }: any) { calls.push('db.create'); return { ...material, ...data }; },
      async findFirst() { return material; },
      async delete() { calls.push('db.delete'); return material; },
    },
  };
  const storage = {
    async upload(key: string) { calls.push(`storage.upload:${key}`); },
    async delete(key: string) { calls.push(`storage.delete:${key}`); },
    async download(key: string) { calls.push(`storage.download:${key}`); return Buffer.from('%PDF-1.4 test'); },
  };
  const { app, register } = setupTeacher(db, storage);
  await register;
  try {
    const listed = await app.inject({ method: 'GET', url: `/${courseId}/materials` });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().data[0].kind, 'PDF');
    assert.equal('storageKey' in listed.json().data[0], false);

    const form = multipartBody('apostila.pdf', 'application/pdf', Buffer.from('%PDF-1.4\ntexto'));
    const uploaded = await app.inject({
      method: 'POST', url: `/${courseId}/materials`,
      headers: { 'content-type': `multipart/form-data; boundary=${form.boundary}` }, payload: form.payload,
    });
    assert.equal(uploaded.statusCode, 201, uploaded.body);
    assert.equal(uploaded.json().data.title, 'Apostila');
    assert.equal(uploaded.json().data.kind, 'PDF');
    assert.equal(calls.some((call) => call.startsWith('storage.upload:video-courses/')), true);

    const removed = await app.inject({ method: 'DELETE', url: `/${courseId}/materials/${materialId}` });
    assert.equal(removed.statusCode, 204, removed.body);
    assert.equal(calls.some((call) => call.startsWith('storage.download:')), true);
    assert.equal(calls.some((call) => call.startsWith('storage.delete:')), true);
    assert.equal(calls.includes('db.delete'), true);
  } finally { await app.close(); }
});

test('invalid or failed uploads create no material row and report a storage error', async () => {
  let creates = 0;
  let uploads = 0;
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseMaterial: { async create() { creates += 1; return material; } },
  };
  const storage = {
    async upload() { uploads += 1; throw new Error('GCS_UPLOAD_FAILED'); },
  };
  const { app, register } = setupTeacher(db, storage);
  await register;
  try {
    const invalid = multipartBody('fake.pdf', 'application/pdf', Buffer.from('not a PDF'));
    const invalidResponse = await app.inject({
      method: 'POST', url: `/${courseId}/materials`,
      headers: { 'content-type': `multipart/form-data; boundary=${invalid.boundary}` }, payload: invalid.payload,
    });
    assert.equal(invalidResponse.statusCode, 422, invalidResponse.body);
    assert.equal(uploads, 0);

    const valid = multipartBody('apostila.pdf', 'application/pdf', Buffer.from('%PDF-1.4\ntexto'));
    const failedResponse = await app.inject({
      method: 'POST', url: `/${courseId}/materials`,
      headers: { 'content-type': `multipart/form-data; boundary=${valid.boundary}` }, payload: valid.payload,
    });
    assert.equal(failedResponse.statusCode, 502, failedResponse.body);
    assert.equal(creates, 0);
  } finally { await app.close(); }
});

test('teacher who does not own the course cannot list or remove its materials', async () => {
  let materialQueries = 0;
  let storageCalls = 0;
  const db = {
    videoCourse: { async findFirst() { return null; } },
    videoCourseMaterial: {
      async findMany() { materialQueries += 1; return [material]; },
      async findFirst() { materialQueries += 1; return material; },
      async delete() { materialQueries += 1; },
    },
  };
  const storage = {
    async upload() { storageCalls += 1; },
    async delete() { storageCalls += 1; },
    async download() { storageCalls += 1; return Buffer.alloc(0); },
  };
  const { app, register } = setupTeacher(db, storage);
  await register;
  try {
    const listed = await app.inject({ method: 'GET', url: `/${courseId}/materials` });
    assert.equal(listed.statusCode, 404);
    const removed = await app.inject({ method: 'DELETE', url: `/${courseId}/materials/${materialId}` });
    assert.equal(removed.statusCode, 404);
    assert.equal(materialQueries, 0);
    assert.equal(storageCalls, 0);
  } finally { await app.close(); }
});

test('teacher role cannot use student material routes even if a student row exists', async () => {
  let queries = 0;
  const db = {
    student: { async findUnique() { queries += 1; return { id: studentId }; } },
    sponsoredSeat: { async findMany() { return []; } },
    videoCourseEnrollment: { async findFirst() { return { course: { id: courseId, status: 'PUBLISHED' } }; } },
    videoCourseMaterial: { async findMany() { return []; } },
  };
  const { app, register } = setupStudent(db, {}, { id: 'teacher-user', role: 'teacher' });
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}/materials` });
    assert.equal(response.statusCode, 403);
    assert.equal(queries, 0);
  } finally { await app.close(); }
});

test('student routes require the explicit student role', async () => {
  let queries = 0;
  const db = { student: { async findUnique() { queries += 1; return { id: studentId }; } } };
  const { app, register } = setupStudent(db, {}, { id: 'user-without-role' } as any);
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}/materials` });
    assert.equal(response.statusCode, 403);
    assert.equal(queries, 0);
  } finally { await app.close(); }
});

test('teacher delete restores the private object if deleting the database row fails', async () => {
  const calls: string[] = [];
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseMaterial: {
      async findFirst() { return material; },
      async delete() { calls.push('db.delete'); throw new Error('database unavailable'); },
    },
  };
  const storage = {
    async download() { calls.push('storage.download'); return Buffer.from('%PDF-1.4 test'); },
    async delete() { calls.push('storage.delete'); },
    async upload() { calls.push('storage.restore'); },
  };
  const { app, register } = setupTeacher(db, storage);
  await register;
  try {
    const response = await app.inject({ method: 'DELETE', url: `/${courseId}/materials/${materialId}` });
    assert.equal(response.statusCode, 500);
    assert.deepEqual(calls, ['storage.download', 'storage.delete', 'db.delete', 'storage.restore']);
  } finally { await app.close(); }
});

test('student material listing and downloads require a published course and active enrollment', async () => {
  let enrolled = true;
  let downloads = 0;
  let enrollmentWhere: any;
  const db = {
    student: { async findUnique() { return { id: studentId }; } },
    sponsoredSeat: { async findMany() { return []; } },
    videoCourseEnrollment: {
      async findFirst(args: any) {
        enrollmentWhere = args.where;
        return enrolled ? { course: { id: courseId, status: 'PUBLISHED' } } : null;
      },
    },
    videoCourseMaterial: {
      async findMany() { return [material]; },
      async findFirst() { return material; },
    },
  };
  const storage = { async download() { downloads += 1; return Buffer.from('%PDF-1.4\ntexto'); } };
  const { app, register } = setupStudent(db, storage);
  await register;
  try {
    const listed = await app.inject({ method: 'GET', url: `/${courseId}/materials` });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().data[0].kind, 'PDF');
    assert.equal('storageKey' in listed.json().data[0], false);
    assert.equal(enrollmentWhere.status, 'ACTIVE');
    assert.equal(enrollmentWhere.revokedAt, null);
    assert.equal(enrollmentWhere.course.status, 'PUBLISHED');
    assert.equal(enrollmentWhere.startsAt.lte instanceof Date, true);
    assert.equal(enrollmentWhere.OR[0].endsAt, null);
    assert.equal(enrollmentWhere.OR[1].endsAt.gt instanceof Date, true);

    const downloaded = await app.inject({ method: 'GET', url: `/${courseId}/materials/${materialId}/download` });
    assert.equal(downloaded.statusCode, 200, downloaded.body);
    assert.match(downloaded.headers['content-disposition'] ?? '', /attachment/);
    assert.equal(downloaded.headers['cache-control'], 'private, no-store');
    assert.equal(downloads, 1);

    enrolled = false;
    const denied = await app.inject({ method: 'GET', url: `/${courseId}/materials/${materialId}/download` });
    assert.equal(denied.statusCode, 404);
    assert.equal(downloads, 1, 'authorization must be rechecked before reading private storage');
  } finally { await app.close(); }
});

test('student cannot list materials for a draft course or read storage without enrollment', async () => {
  let materialQueries = 0;
  let downloads = 0;
  const db = {
    student: { async findUnique() { return { id: studentId }; } },
    sponsoredSeat: { async findMany() { return []; } },
    videoCourseEnrollment: { async findFirst() { return null; } },
    videoCourseMaterial: {
      async findMany() { materialQueries += 1; return [material]; },
      async findFirst() { materialQueries += 1; return material; },
    },
  };
  const storage = { async download() { downloads += 1; return Buffer.from('%PDF-1.4'); } };
  const { app, register } = setupStudent(db, storage);
  await register;
  try {
    const listed = await app.inject({ method: 'GET', url: `/${courseId}/materials` });
    assert.equal(listed.statusCode, 404);
    const downloaded = await app.inject({ method: 'GET', url: `/${courseId}/materials/${materialId}/download` });
    assert.equal(downloaded.statusCode, 404);
    assert.equal(materialQueries, 0);
    assert.equal(downloads, 0);
  } finally { await app.close(); }
});
