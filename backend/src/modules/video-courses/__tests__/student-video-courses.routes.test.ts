import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { studentVideoCoursesRoutes } from '../student-video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const lessonId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';

const storageEnv = { COURSE_VIDEOS_GCS_BUCKET: 'mmia-videoaulas-teste' };

function setup(db: Record<string, any>, user: { id: string; role?: string } | null = { id: 'student-user', role: 'student' }) {
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  return { app, register: app.register(studentVideoCoursesRoutes, {
    db: db as never,
    storageEnv,
    courseVideoStorage: { readStream: (key: string) => Readable.from([key.endsWith('.m3u8') ? '#EXTM3U\n#EXT-X-VERSION:3\nsegments/0001.ts\n' : Buffer.from('segment')]) },
    auth: async (request: any) => { request.user = user; },
  }) };
}

function baseDb(overrides: Record<string, any> = {}) {
  return {
    student: { async findUnique() { return { id: studentId }; } },
    videoCourseEnrollment: {
      async findFirst() {
        return {
          startsAt: new Date('2026-01-01T00:00:00Z'),
          endsAt: null,
          course: {
            id: courseId, title: 'Curso', description: 'Descrição', coverKey: null, status: 'PUBLISHED',
            teacher: { fullName: 'Professora' }, monitor: { id: 'monitor', name: 'Monitor' },
            modules: [{ id: 'module', title: 'Módulo', position: 0, lessons: [{ id: lessonId, title: 'Aula', position: 0, durationSeconds: 120, videos: [{ processingStatus: 'READY', uploadStatus: 'UPLOADED', outputKey: 'video-courses/v1/hls/index.m3u8' }] }] }],
          },
        };
      },
      async findMany() { return []; },
    },
    videoCourseLesson: {
      async findFirst() {
        return { id: lessonId, videos: [{ processingStatus: 'READY', uploadStatus: 'UPLOADED', outputKey: 'video-courses/v1/hls/index.m3u8' }] };
      },
    },
    ...overrides,
  };
}

test('student course list refuses a non-student session', async () => {
  const db = { ...baseDb(), student: { async findUnique() { return null; } } };
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: '/' });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.code, 'FORBIDDEN');
  } finally { await app.close(); }
});

test('student cannot open a course without an active enrollment', async () => {
  const db = baseDb({ videoCourseEnrollment: { async findFirst() { return null; }, async findMany() { return []; } } });
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}` });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'COURSE_NOT_FOUND');
  } finally { await app.close(); }
});

test('revoked or expired enrollment does not reach the course query', async () => {
  let coursesFound = 0;
  const db = baseDb({ videoCourseEnrollment: { async findFirst() { return null; }, async findMany() { coursesFound += 1; return []; } } });
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}` });
    assert.equal(response.statusCode, 404);
    assert.equal(coursesFound, 0);
  } finally { await app.close(); }
});

test('lesson from another course is denied even with an active enrollment', async () => {
  const db = baseDb({ videoCourseLesson: { async findFirst() { return null; } } });
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback` });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'LESSON_NOT_FOUND');
  } finally { await app.close(); }
});

test('video that is not READY is denied', async () => {
  const db = baseDb({ videoCourseLesson: { async findFirst() { return { id: lessonId, videos: [{ processingStatus: 'PROCESSING', uploadStatus: 'UPLOADED', outputKey: null }] }; } } });
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback` });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'VIDEO_NOT_READY');
  } finally { await app.close(); }
});

test('enrolled student receives an authenticated HLS playback URL without internal data', async () => {
  const { app, register } = setup(baseDb());
  await register;
  try {
    const detail = await app.inject({ method: 'GET', url: `/${courseId}` });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().data.modules[0].lessons[0].video.status, 'READY');
    assert.equal('priceCents' in detail.json().data, false);
    assert.equal(JSON.stringify(detail.json()).includes('video-courses/'), false);

    const response = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback` });
    assert.equal(response.statusCode, 200);
    assert.match(response.json().data.playbackUrl, new RegExp(`/api/v1/student/courses/${courseId}/lessons/${lessonId}/playback/index\\.m3u8$`));
    assert.deepEqual(response.json().data.captions, []);
  } finally { await app.close(); }
});

test('each manifest and segment request revalidates the enrollment', async () => {
  let allowed = true;
  const db = baseDb({ videoCourseEnrollment: {
    async findFirst() { return allowed ? { startsAt: new Date('2026-01-01T00:00:00Z'), endsAt: null, course: { id: courseId, title: 'Curso', modules: [], teacher: null, monitor: null } } : null; },
    async findMany() { return []; },
  } });
  const { app, register } = setup(db);
  await register;
  try {
    const child = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/high/child.m3u8` });
    assert.equal(child.statusCode, 200, child.body);
    assert.match(String(child.headers['content-type']), /application\/vnd.apple.mpegurl/);
    assert.match(child.body, /\/playback\/high\/segments\/0001\.ts/);
    const manifestPath = `/${courseId}/lessons/${lessonId}/playback/index.m3u8`;
    const first = await app.inject({ method: 'GET', url: manifestPath });
    assert.equal(first.statusCode, 200);
    assert.match(first.body, /\/api\/v1\/student\/courses\/.*\/segments\/0001\.ts/);

    allowed = false;
    const revokedChild = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/high/child.m3u8` });
    assert.equal(revokedChild.statusCode, 404);
    const segment = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/segments/0001.ts` });
    assert.equal(segment.statusCode, 404);
    assert.equal(segment.json().error.code, 'COURSE_NOT_FOUND');
  } finally { await app.close(); }
});

test('draft course is not listed or opened', async () => {
  let filters: any[] = [];
  const db = baseDb({ videoCourseEnrollment: {
    async findFirst(args: any) { filters.push(args); return null; },
    async findMany(args: any) { filters.push(args); return []; },
  } });
  const { app, register } = setup(db);
  await register;
  try {
    const list = await app.inject({ method: 'GET', url: '/' });
    assert.equal(list.statusCode, 200);
    assert.deepEqual(list.json().data, []);
    assert.equal(filters[0].where.course.status, 'PUBLISHED');
  } finally { await app.close(); }
});

test('detalhe do aluno preserva hierarquia entre módulos', async () => {
  const db = baseDb();
  const original = db.videoCourseEnrollment.findFirst;
  db.videoCourseEnrollment.findFirst = async () => {
    const enrollment = await original();
    const root = enrollment.course.modules[0]!;
    enrollment.course.modules.push({ ...root, id: 'submodule', title: 'Subpasta', position: 1, parentId: root.id, lessons: [] } as typeof root);
    return enrollment;
  };
  const { app, register } = setup(db); await register;
  try { const response = await app.inject({ method:'GET', url:`/${courseId}` });
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.json().data.modules[1].parentId,'module');
    assert.equal(response.json().data.modules[0].lessons[0].id,lessonId);
  } finally { await app.close(); }
});
