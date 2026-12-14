import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import type { PricingPolicy } from '../../payments/domain/gross-pricing.js';
import { videoCoursesRoutes } from '../video-courses.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const lessonId = '22222222-2222-4222-8222-222222222222';
const monitorId = '33333333-3333-4333-8333-333333333333';

function setup(db: Record<string, any>, role = 'teacher', storageEnv: Record<string, string> = {}, fetcher?: typeof fetch, pricingPolicy?: PricingPolicy) {
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  return { app, register: app.register(videoCoursesRoutes, {
    db: db as never,
    storageEnv,
    fetcher,
    pricingPolicy,
    courseVideoStorage: {
      async createResumableUpload() { throw new Error('COURSE_VIDEO_STORAGE_NOT_CONFIGURED:COURSE_VIDEOS_GCS_BUCKET'); },
      readStream: (key: string) => Readable.from([key.endsWith('.m3u8') ? '#EXTM3U\n#EXT-X-VERSION:3\nsegment-0001.ts\n' : Buffer.from('segment')]),
    },
    auth: async (request: any) => { request.user = { id: 'teacher-user', role }; },
  }) };
}

test('course visibility is reversible and scoped to its owner', async () => {
  let hiddenAt: Date | null = null;
  const db = { videoCourse: { async updateMany(args: any) {
    if (args.where.id !== courseId || args.where.teacher.userId !== 'teacher-user') return { count: 0 };
    hiddenAt = args.data.hiddenAt;
    return { count: 1 };
  } } };
  const { app, register } = setup(db); await register;
  try {
    const hide = await app.inject({ method: 'PATCH', url: `/${courseId}/visibility`, payload: { hidden: true } });
    assert.equal(hide.statusCode, 200); assert.ok(hiddenAt);
    const restore = await app.inject({ method: 'PATCH', url: `/${courseId}/visibility`, payload: { hidden: false } });
    assert.equal(restore.statusCode, 200); assert.equal(hiddenAt, null);
    const other = await app.inject({ method: 'PATCH', url: `/${lessonId}/visibility`, payload: { hidden: true } });
    assert.equal(other.statusCode, 404);
    const invalid = await app.inject({ method: 'PATCH', url: `/${courseId}/visibility`, payload: { hidden: 'yes' } });
    assert.equal(invalid.statusCode, 422);
  } finally { await app.close(); }
});

test('course update rejects a monitor owned by another teacher before persistence', async () => {
  let updates = 0;
  const db = {
    videoCourse: {
      async findFirst() { return { id: courseId, status: 'DRAFT', teacherId: 'teacher-1' }; },
      async update() { updates += 1; },
    },
    monitor: { async findFirst() { return null; } },
  };
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { monitorId } });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, 'MONITOR_NOT_FOUND');
    assert.equal(updates, 0);
  } finally { await app.close(); }
});

test('course accepts subject from its monitor and rejects a subject from a different monitor', async () => {
  const subjectId = '44444444-4444-4444-8444-444444444444';
  const course = { id: courseId, status: 'DRAFT', teacherId: 'teacher-1', monitorId, title: 'Course', modules: [], updatedAt: new Date(), monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 0, teacherId: 'teacher-1' }, teacher: { status: 'active', paymentAccounts: [] } };
  let updateCount = 0;
  let savedSubject: string | null | undefined;
  const db = {
    videoCourse: { async findFirst() { return course; }, async update(args: any) { updateCount += 1; savedSubject = args.data.subjectId; } },
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) { return values[0] === subjectId ? [{ id: subjectId }] : []; },
    async $executeRaw(_strings: TemplateStringsArray, ...values: unknown[]) { savedSubject = values[0] as string | null; return 1; },
  };
  const { app, register } = setup(db); await register;
  try {
    const accepted = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { subjectId } });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(updateCount, 1);
    assert.equal(savedSubject, subjectId);
    const rejected = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { subjectId: '55555555-5555-4555-8555-555555555555' } });
    assert.equal(rejected.statusCode, 422);
    assert.equal(rejected.json().error.code, 'SUBJECT_NOT_IN_MONITOR');
    assert.equal(updateCount, 1);
  } finally { await app.close(); }
});

test('module accepts a subject from its course monitor and rejects a subject from another monitor', async () => {
  const subjectId = '66666666-6666-4666-8666-666666666666';
  const moduleId = '77777777-7777-4777-8777-777777777777';
  const course = { id: courseId, status: 'DRAFT', teacherId: 'teacher-1', monitorId, title: 'Course', modules: [], updatedAt: new Date(), monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 0, teacherId: 'teacher-1' }, teacher: { status: 'active', paymentAccounts: [] } };
  let moduleUpdates = 0; let savedSubject: string | null | undefined;
  const db = {
    videoCourse: { async findFirst() { return course; } },
    videoCourseModule: { async updateMany() { moduleUpdates += 1; return { count: 1 }; } },
    async $queryRaw(_strings: TemplateStringsArray, ...values: unknown[]) { return values[0] === subjectId ? [{ id: subjectId }] : []; },
    async $executeRaw(_strings: TemplateStringsArray, ...values: unknown[]) { savedSubject = values[0] as string | null; return 1; },
  };
  const { app, register } = setup(db); await register;
  try {
    const accepted = await app.inject({ method: 'PATCH', url: `/${courseId}/modules/${moduleId}`, payload: { title: 'Module', subjectId } });
    assert.equal(accepted.statusCode, 200, accepted.body);
    assert.equal(savedSubject, subjectId);
    const rejected = await app.inject({ method: 'PATCH', url: `/${courseId}/modules/${moduleId}`, payload: { title: 'Module', subjectId: '88888888-8888-4888-8888-888888888888' } });
    assert.equal(rejected.statusCode, 422);
    assert.equal(rejected.json().error.code, 'SUBJECT_NOT_IN_MONITOR');
    assert.equal(moduleUpdates, 1);
  } finally { await app.close(); }
});

test('video upload setup fails explicitly when GCS is unconfigured and creates no upload row', async () => {
  let creates = 0;
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, videos: [] }; } },
    videoCourseVideo: { async create() { creates += 1; } },
  };
  const { app, register } = setup(db);
  await register;
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video-uploads`, payload: { fileName: 'aula.mp4', sizeBytes: 1024, contentType: 'video/mp4' } });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal(response.json().error.code, 'VIDEO_STORAGE_NOT_CONFIGURED');
    assert.equal(creates, 0);
  } finally { await app.close(); }
});

test('complete rejects a GCS object whose actual size differs from the requested upload', async () => {
  let queued = 0;
  let videoUpdate: any;
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, videos: [] }; } },
    videoCourseVideo: {
      async findFirst() { return { id: '44444444-4444-4444-8444-444444444444', lessonId, storageKey: 'video-courses/course/lesson/source', contentType: 'video/mp4', sizeBytes: 1024n, uploadStatus: 'UPLOADING', processingStatus: 'NOT_QUEUED', uploadExpiresAt: new Date(Date.now() + 60_000) }; },
      async update(args: any) { videoUpdate = args; },
    },
    $transaction: async (callback: (tx: any) => Promise<unknown>) => callback({
      videoCourseVideo: { async update(args: any) { videoUpdate = args; } },
      videoCourseProcessingJob: { async upsert() { queued += 1; } },
    }),
  };
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(videoCoursesRoutes, {
    db: db as never,
    storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'mmia-videoaulas-teste' },
    courseVideoStorage: { async getMetadata() { return { sizeBytes: 900, contentType: 'video/mp4', etag: 'etag' }; }, async delete() { return; } },
    auth: async (request: any) => { request.user = { id: 'teacher-user', role: 'teacher' }; },
  } as any);
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video-uploads/44444444-4444-4444-8444-444444444444/complete` });
    assert.equal(response.statusCode, 422);
    assert.equal(response.json().error.code, 'VIDEO_UPLOAD_INVALID');
    assert.equal(videoUpdate.data.uploadStatus, 'FAILED');
    assert.equal(queued, 0);
  } finally { await app.close(); }
});

test('video upload creates a GCS resumable session without a signed S3 URL', async () => {
  let persisted: any;
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, videos: [] }; } },
    $transaction: async (callback: (tx: any) => Promise<unknown>) => callback({
      async $queryRaw() {},
      videoCourseVideo: {
        async findFirst() { return null; },
        async create({ data }: any) { persisted = data; return { id: '44444444-4444-4444-8444-444444444444', ...data }; },
      },
    }),
  };
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(videoCoursesRoutes, {
    db: db as never,
    storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'mmia-videoaulas-teste' },
    courseVideoStorage: { async createResumableUpload(key: string, contentType: string, origin: string) { assert.match(key, /^video-courses\/.+\/source$/); assert.equal(contentType, 'video/mp4'); assert.equal(origin, 'http://localhost:3016'); return 'http://127.0.0.1:59444/upload/resumable?session=opaque'; } },
    auth: async (request: any) => { request.user = { id: 'teacher-user', role: 'teacher' }; },
  } as any);
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/video-uploads`, headers: { origin: 'http://localhost:3016' }, payload: { fileName: 'aula.mp4', sizeBytes: 2048, contentType: 'video/mp4' } });
    assert.equal(response.statusCode, 201, response.body);
    assert.match(response.json().data.uploadUrl, /^http:\/\/127\.0\.0\.1:59444\/upload/);
    assert.equal(response.json().data.method, 'PUT');
    assert.equal(persisted.storageKey.startsWith(`video-courses/${courseId}/lessons/${lessonId}/`), true);
    assert.equal(persisted.uploadStatus, 'UPLOADING');
  } finally { await app.close(); }
});

test('course routes reject non-teacher roles before querying persistence', async () => {
  let queries = 0;
  const { app, register } = setup({ videoCourse: { async findMany() { queries += 1; return []; } } }, 'student');
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: '/' });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.code, 'FORBIDDEN');
    assert.equal(queries, 0);
  } finally { await app.close(); }
});

test('offer preview uses monitor annual price and exposes the teacher split only in the teacher route', async () => {
  const course = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: null,
    priceCents: 255_680, status: 'DRAFT', updatedAt: new Date('2026-11-26T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', generalStatus: 'APPROVED', walletId: 'wallet-1' }] },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 5_990, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  const { app, register } = setup({ videoCourse: { async findFirst() { return course; } } });
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: `/${courseId}/offer-preview` });
    assert.equal(response.statusCode, 200, response.body);
    const { pricing, ...existingFields } = response.json().data;
    assert.equal(pricing.annual.policyConfigured, true);
    assert.equal(pricing.annual.platformFloorCents, 35_491);
    assert.equal(pricing.annual.saleCents, 284_432);
    assert.equal(pricing.annual.platformCents, 105_456);
    assert.deepEqual(existingFields, {
      courseCents: 255_680,
      teacherCents: 178_976,
      commissionCents: 76_704,
      monitorPlatformCents: 28_752,
      studentTotalCents: 284_432,
      maxInstallments: 10,
      comboExtraAnnualCents: null,
    });
  } finally { await app.close(); }
});

test('publish responds with concrete readiness blockers and does not publish an incomplete course', async () => {
  let updates = 0;
  const course = {
    id: courseId, teacherId: 'teacher-1', monitorId: null, title: 'Curso', description: '', coverKey: null,
    priceCents: 0, status: 'DRAFT', updatedAt: new Date('2026-11-26T12:00:00Z'), modules: [], monitor: null,
  };
  const { app, register } = setup({
    videoCourse: { async findFirst() { return course; }, async update() { updates += 1; } },
  });
  await register;
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/publish` });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'COURSE_PUBLISH_BLOCKED');
    assert.deepEqual(response.json().error.details.pending.map((item: { code: string }) => item.code), ['COVER_REQUIRED', 'MONITOR_REQUIRED', 'TEACHER_NOT_ACTIVE', 'PAYOUT_ACCOUNT_NOT_READY', 'LESSONS_REQUIRED', 'PRICE_REQUIRED']);
    assert.equal(updates, 0);
  } finally { await app.close(); }
});

test('ready preview returns an API URL and serves an authenticated rewritten HLS manifest', async () => {
  const outputKey = `video-courses/${courseId}/hls/index.m3u8`;
  const db = {
    videoCourse: { async findFirst() { return { id: courseId, status: 'DRAFT' }; } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, videos: [{ id: 'video-1', processingStatus: 'READY', outputKey }] }; } },
  };
  const { app, register } = setup(db, 'teacher', {
    AWS_REGION: 'sa-east-1', AWS_ACCESS_KEY_ID: 'test-access', AWS_SECRET_ACCESS_KEY: 'test-secret', VIDEO_COURSES_S3_BUCKET: 'private-course-videos',
  }, async () => new Response('#EXTM3U\nsegment-0001.ts\n', { status: 200 }));
  await register;
  try {
    const preview = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/preview`, headers: { host: 'localhost:8453' } });
    assert.equal(preview.statusCode, 200, preview.body);
    assert.equal(preview.json().data.playbackUrl, `http://localhost:8453/api/v1/teachers/me/courses/${courseId}/lessons/${lessonId}/playback/index.m3u8`);
    const child = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/high/child.m3u8` });
    assert.equal(child.statusCode, 200, child.body);
    assert.match(String(child.headers['content-type']), /application\/vnd.apple.mpegurl/);
    assert.match(child.body, /\/playback\/high\/segment-0001\.ts/);
    const manifest = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/index.m3u8`, headers: { host: 'localhost:8453' } });
    assert.equal(manifest.statusCode, 200, manifest.body);
    assert.equal(manifest.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.match(manifest.body, new RegExp(`/api/v1/teachers/me/courses/${courseId}/lessons/${lessonId}/playback/segment-0001\\.ts`));
  } finally { await app.close(); }
});

test('curso usa o piso anual configurado no cadastro, na alteração, na publicação e na oferta', async () => {
  const course = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: 'capa',
    priceCents: 70000, status: 'DRAFT', updatedAt: new Date('2026-11-26T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', generalStatus: 'APPROVED', walletId: 'wallet-1' }] },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 5981, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  let writes = 0;
  const db = {
    teacher: { async findUnique() { return { id: course.teacherId }; } },
    videoCourse: {
      async findFirst() { return course; },
      async create(args: { data: { priceCents?: number } }) { writes += 1; course.priceCents = args.data.priceCents ?? 0; return course; },
      async update(args: { data: { priceCents?: number } }) { writes += 1; Object.assign(course, args.data); },
    },
  };
  const { app, register } = setup(db, 'teacher', {}, undefined, { courseFloor: { annual: 24000 }, comboFloor: { annual: 50000 } });
  await register;
  try {
    const blocked = [
      await app.inject({ method: 'POST', url: '/', payload: { title: 'Curso', priceCents: 70000 } }),
      await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { priceCents: 70000 } }),
      await app.inject(`/${courseId}/offer-preview`),
    ];
    assert.deepEqual(blocked.map((r) => r.statusCode), [422, 422, 409]);
    assert.deepEqual(blocked.map((r) => r.json().error.code), Array(3).fill('PRICE_BELOW_PLATFORM_FLOOR'));
    const publish = await app.inject({ method: 'POST', url: `/${courseId}/publish` });
    assert.equal(publish.statusCode, 409);
    assert.ok(publish.json().error.details.pending.some((entry: { code: string }) => entry.code === 'PRICE_BELOW_PLATFORM_FLOOR'));
    assert.equal(writes, 0);
    const created = await app.inject({ method: 'POST', url: '/', payload: { title: 'Curso', priceCents: 80000 } });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(course.priceCents, 80000);
    assert.equal((await app.inject(`/${courseId}/offer-preview`)).statusCode, 200);

    course.status = 'PUBLISHED';
    const edited = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { priceCents: 81000 } });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(course.priceCents, 81000);
    assert.equal((await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { title: 'Outro título', priceCents: 82000 } })).statusCode, 409);
  } finally { await app.close(); }
});

test('curso com política ausente continua editável como rascunho e não publica', async () => {
  const course = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: 'capa',
    priceCents: 255_680, status: 'DRAFT', updatedAt: new Date('2026-11-26T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', walletId: 'wallet-1' }] },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 5980, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  const { app, register } = setup({ videoCourse: {
    async findFirst() { return course; },
    async update({ data }: { data: Record<string, unknown> }) { Object.assign(course, data); },
  } }, 'teacher', {}, undefined, {});
  await register;
  try {
    const update = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { priceCents: 260_000 } });
    assert.equal(update.statusCode, 200, update.body);
    assert.equal(course.priceCents, 260_000);
    const publish = await app.inject({ method: 'POST', url: `/${courseId}/publish` });
    assert.equal(publish.statusCode, 409);
    assert.ok(publish.json().error.details.pending.some((entry: { code: string }) => entry.code === 'COURSE_PRICING_POLICY_REQUIRED'));
    assert.equal(course.status, 'DRAFT');
  } finally { await app.close(); }
});

test('curso publicado não muda de preço sem política de curso; rascunho segue editável', async () => {
  const course = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: 'capa',
    priceCents: 255_680, status: 'PUBLISHED', updatedAt: new Date('2026-11-26T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', walletId: 'wallet-1' }] },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 5980, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  let writes = 0;
  const { app, register } = setup({ videoCourse: {
    async findFirst() { return course; },
    async update({ data }: { data: Record<string, unknown> }) { writes += 1; Object.assign(course, data); },
  } }, 'teacher', {}, undefined, {});
  await register;
  try {
    const blocked = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { priceCents: 1000 } });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.code, 'COURSE_PRICING_POLICY_REQUIRED');
    assert.equal(writes, 0);
    assert.equal(course.priceCents, 255_680);
    course.status = 'DRAFT';
    const draft = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { priceCents: 1000 } });
    assert.equal(draft.statusCode, 200, draft.body);
    assert.equal(course.priceCents, 1000);
  } finally { await app.close(); }
});

test('preço legado acima do teto de catálogo recebe CATALOG_PRICE_OUT_OF_RANGE na prévia e na publicação, não erro de piso', async () => {
  const course = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: 'capa',
    priceCents: 80_000, status: 'DRAFT', updatedAt: new Date('2026-11-26T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [{ status: 'APPROVED', generalStatus: 'APPROVED', walletId: 'wallet-1' }] },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 100_000_001, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  const { app, register } = setup({ videoCourse: { async findFirst() { return course; } } }, 'teacher', {}, undefined, { courseFloor: { annual: 24000 }, comboFloor: { annual: 50000 } });
  await register;
  try {
    const monitorOver = await app.inject(`/${courseId}/offer-preview`);
    assert.equal(monitorOver.statusCode, 409, monitorOver.body);
    assert.equal(monitorOver.json().error.code, 'CATALOG_PRICE_OUT_OF_RANGE');
    course.monitor.priceCents = 5980;
    course.priceCents = 100_000_001;
    const courseOver = await app.inject(`/${courseId}/offer-preview`);
    assert.equal(courseOver.json().error.code, 'CATALOG_PRICE_OUT_OF_RANGE');
    const publish = await app.inject({ method: 'POST', url: `/${courseId}/publish` });
    assert.equal(publish.statusCode, 409);
    const codes = publish.json().error.details.pending.map((entry: { code: string }) => entry.code);
    assert.ok(codes.includes('CATALOG_PRICE_OUT_OF_RANGE'), codes.join(','));
    assert.ok(!codes.includes('PRICE_REQUIRED') && !codes.includes('PRICE_BELOW_PLATFORM_FLOOR'));
    // No teto exato, a oferta anual do combo fica dentro do limite armazenável.
    course.priceCents = 100_000_000;
    course.monitor.priceCents = 100_000_000;
    const atCap = await app.inject(`/${courseId}/offer-preview`);
    assert.equal(atCap.statusCode, 200, atCap.body);
    assert.equal(atCap.json().data.studentTotalCents, 100_000_000 + 480_000_000);
  } finally { await app.close(); }
});

test('combo próprio: PATCH valida contra o piso e a prévia usa curso + acréscimo', async () => {
  const course: Record<string, any> = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso Pré-IFF', description: '', coverKey: 'capa',
    priceCents: 86304, comboExtraAnnualCents: null, status: 'PUBLISHED', updatedAt: new Date('2026-12-12T12:00:00Z'), modules: [],
    teacher: { status: 'active', paymentAccounts: [] },
    monitor: { id: monitorId, name: 'Pré-IFF', status: 'PUBLISHED', priceCents: 5990, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  let writes = 0;
  const db = { videoCourse: {
    async findFirst() { return course; },
    async update({ data }: { data: Record<string, unknown> }) { writes += 1; Object.assign(course, data); },
  } };
  const proposed = { courseFloor: { monthly: 2697, annual: 25891 }, comboFloor: { monthly: 3697, annual: 35491 } };
  const { app, register } = setup(db, 'teacher', {}, undefined, proposed);
  await register;
  try {
    const legacy = await app.inject(`/${courseId}/offer-preview`);
    assert.equal(legacy.statusCode, 200, legacy.body);
    assert.equal(legacy.json().data.studentTotalCents, 86304 + 28752);
    const below = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: 19198 } });
    assert.equal(below.statusCode, 422, below.body);
    assert.equal(below.json().error.code, 'PRICE_BELOW_PLATFORM_FLOOR');
    assert.equal(writes, 0);
    // Curso publicado aceita só campos de preço.
    assert.equal((await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: 19200, title: 'x' } })).statusCode, 409);
    const saved = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: 19200 } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(course.comboExtraAnnualCents, 19200);
    const preview = await app.inject(`/${courseId}/offer-preview`);
    assert.equal(preview.statusCode, 200, preview.body);
    const data = preview.json().data;
    assert.equal(data.studentTotalCents, 105504);
    assert.equal(data.comboExtraAnnualCents, 19200);
    assert.deepEqual([data.pricing.annual.teacherCents, data.pricing.annual.platformCents], [70013, 35491]);
    assert.equal(data.pricing.monthly.saleCents, 10990);
    // Baixar o preço do curso com combo próprio revalida o combo.
    const cheaper = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { priceCents: 86000 } });
    assert.equal(cheaper.statusCode, 422, cheaper.body);
    assert.equal(course.priceCents, 86304);
    // null remove o preço próprio e volta à fórmula padrão.
    assert.equal((await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: null } })).statusCode, 200);
    assert.equal(course.comboExtraAnnualCents, null);
    // Sem monitor próprio não há combo próprio.
    course.monitor = null;
    const noMonitor = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: 19200 } });
    assert.equal(noMonitor.json().error.code, 'COMBO_MONITOR_REQUIRED');
  } finally { await app.close(); }
});

test('combo próprio com monitor abaixo do piso: PATCH e prévia dizem que o problema é o preço do monitor, com o mínimo em reais', async () => {
  const course: Record<string, any> = {
    id: courseId, teacherId: 'teacher-1', monitorId, title: 'Curso', description: '', coverKey: 'capa',
    priceCents: 86304, comboExtraAnnualCents: null, status: 'DRAFT', updatedAt: new Date('2026-12-14T12:00:00Z'), modules: [],
    teacher: { currentPaymentAccount: null },
    monitor: { id: monitorId, name: 'Monitor', status: 'PUBLISHED', priceCents: 1000, teacherId: 'teacher-1', teacher: { teacherPercentage: 50 } },
  };
  let writes = 0;
  const db = { videoCourse: {
    async findFirst() { return course; },
    async update({ data }: { data: Record<string, unknown> }) { writes += 1; Object.assign(course, data); },
  } };
  const policy = { courseFloor: { monthly: 2697, annual: 25891 }, comboFloor: { monthly: 3697, annual: 35491 } };
  const { app, register } = setup(db, 'teacher', {}, undefined, policy);
  await register;
  try {
    const response = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: 20000 } });
    assert.equal(response.statusCode, 422, response.body);
    const error = response.json().error;
    assert.equal(error.code, 'COMBO_MONITOR_PRICE_BELOW_FLOOR');
    assert.match(error.message, /combo exige que o monitor do professor tenha preço mensal de pelo menos R\$\s?59,80/);
    assert.match(error.message, /monitor vinculado está em R\$\s?10,00\/mês/);
    assert.doesNotMatch(error.message, /Preço mínimo anual/);
    assert.equal(writes, 0);
    course.comboExtraAnnualCents = 20000;
    const preview = await app.inject(`/${courseId}/offer-preview`);
    assert.equal(preview.statusCode, 409, preview.body);
    assert.equal(preview.json().error.code, 'COMBO_MONITOR_PRICE_BELOW_FLOOR');
    // Com o monitor no piso ou acima, o mesmo acréscimo passa.
    course.comboExtraAnnualCents = null; course.monitor.priceCents = 9900;
    const ok = await app.inject({ method: 'PATCH', url: `/${courseId}`, payload: { comboExtraAnnualCents: 20000 } });
    assert.equal(ok.statusCode, 200, ok.body);
  } finally { await app.close(); }
});
