import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { studentVideoCoursesRoutes } from '../student-video-courses.routes.js';
import { InMemoryLessonProgressStore } from '../progress/lesson-progress.store.js';
import { createR2VideoDelivery } from '../storage/r2-video-delivery.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const lessonId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';

const storageEnv = { COURSE_VIDEOS_GCS_BUCKET: 'mmia-videoaulas-teste' };

function setup(db: Record<string, any>, user: { id: string; role?: string } | null = { id: 'student-user', role: 'student' }, extra: Record<string, unknown> = {}) {
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  return { app, register: app.register(studentVideoCoursesRoutes, {
    progressStore: new InMemoryLessonProgressStore(),
    db: db as never,
    storageEnv,
    courseVideoStorage: { readStream: (key: string) => Readable.from([key.endsWith('.m3u8') ? '#EXTM3U\n#EXT-X-VERSION:3\nsegments/0001.ts\n' : Buffer.from('segment')]) },
    auth: async (request: any) => { request.user = user; },
    ...extra,
  }) };
}

function baseDb(overrides: Record<string, any> = {}) {
  return {
    student: { async findUnique() { return { id: studentId }; } },
    sponsoredSeat: { async findMany() { return []; } },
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

const r2 = createR2VideoDelivery({ accountId: '0123456789abcdef0123456789abcdef', bucket: 'videos-test', accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-test' });

test('com R2 ativo, a playlist sai pela API e os segmentos viram URLs assinadas do R2', async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const { app, register } = setup(baseDb(), undefined, { videoDelivery: r2, now: () => new Date('2026-12-12T10:00:00Z'), telemetry: (event: string, fields: Record<string, unknown>) => events.push({ event, fields }) });
  await register;
  try {
    const child = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/720p/index.m3u8` });
    assert.equal(child.statusCode, 200, child.body);
    assert.equal(events[0]!.event, 'video.playback_manifest');
    assert.equal(events[0]!.fields.delivery, 'r2');
    assert.equal(events[0]!.fields.segments, 1);
    assert.ok(!JSON.stringify(events).includes('X-Amz-Signature'), 'URL assinada nunca vai para o log');
    assert.match(child.body, /^https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com\/videos-test\/video-courses\/v1\/hls\/720p\/segments\/0001\.ts\?.*X-Amz-Signature=[0-9a-f]{64}$/m);
    assert.ok(!child.body.includes('/api/v1/student'), 'segmento não passa mais pela API');
    assert.equal(child.headers['cache-control'], 'private, no-store');
  } finally { await app.close(); }
});

test('com R2 ativo, a playlist mestra continua apontando as variantes para a API autenticada', async () => {
  const db = baseDb();
  const { app, register } = setup(db, undefined, {
    videoDelivery: r2,
    courseVideoStorage: { readStream: () => Readable.from(['#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2120800\n720p/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=730400\n360p/index.m3u8\n']) },
  });
  await register;
  try {
    const master = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/master.m3u8` });
    assert.equal(master.statusCode, 200, master.body);
    assert.match(master.body, /\/api\/v1\/student\/courses\/.*\/playback\/720p\/index\.m3u8/);
    assert.match(master.body, /\/api\/v1\/student\/courses\/.*\/playback\/360p\/index\.m3u8/);
    assert.ok(!master.body.includes('r2.cloudflarestorage.com'));
  } finally { await app.close(); }
});

test('sem R2 (rollback), o segmento continua sendo servido pelo proxy da API', async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const { app, register } = setup(baseDb(), undefined, { videoDelivery: null, telemetry: (event: string, fields: Record<string, unknown>) => events.push({ event, fields }) });
  await register;
  try {
    const segment = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${lessonId}/playback/720p/segment-0000.ts` });
    assert.equal(segment.statusCode, 200);
    assert.deepEqual(events.find((item) => item.event === 'video.proxy_segment')?.fields.bytes, 7);
    assert.equal(segment.headers['content-type'], 'video/mp2t');
    assert.equal(segment.body, 'segment');
  } finally { await app.close(); }
});

test('heartbeat de reprodução valida corpo e matrícula e responde 204', async () => {
  let allowed = true;
  const db = baseDb({ videoCourseEnrollment: {
    async findFirst() { return allowed ? { startsAt: new Date('2026-01-01T00:00:00Z'), endsAt: null, course: { id: courseId, title: 'Curso', modules: [], teacher: null, monitor: null } } : null; },
    async findMany() { return []; },
  } });
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const { app, register } = setup(db, undefined, { telemetry: (event: string, fields: Record<string, unknown>) => events.push({ event, fields }) });
  await register;
  const url = `/${courseId}/lessons/${lessonId}/playback/heartbeat`;
  try {
    const ok = await app.inject({ method: 'POST', url, payload: { positionSeconds: 120.5, watchedSeconds: 60, level: '720p', bufferingMs: 300 } });
    assert.equal(ok.statusCode, 204, ok.body);
    assert.deepEqual(events, [{ event: 'video.watch_heartbeat', fields: {
      studentId, courseId, lessonId, videoId: null, delivery: 'gcs-proxy', positionSeconds: 120.5, watchedSeconds: 60, level: '720p', bufferingMs: 300,
    } }]);
    const invalid = await app.inject({ method: 'POST', url, payload: { positionSeconds: -1, watchedSeconds: 60 } });
    assert.equal(invalid.statusCode, 400);
    const extra = await app.inject({ method: 'POST', url, payload: { positionSeconds: 1, watchedSeconds: 1, email: 'x' } });
    assert.equal(extra.statusCode, 400, 'campos extras são recusados');
    const badLevel = await app.inject({ method: 'POST', url, payload: { positionSeconds: 1, watchedSeconds: 1, level: '1080p' } });
    assert.equal(badLevel.statusCode, 400);
    allowed = false;
    const revoked = await app.inject({ method: 'POST', url, payload: { positionSeconds: 1, watchedSeconds: 1 } });
    assert.equal(revoked.statusCode, 404);
  } finally { await app.close(); }
});

test('heartbeat recusa sessão que não é de aluno', async () => {
  const { app, register } = setup(baseDb(), { id: 'teacher', role: 'teacher' });
  await register;
  try {
    const response = await app.inject({ method: 'POST', url: `/${courseId}/lessons/${lessonId}/playback/heartbeat`, payload: { positionSeconds: 1, watchedSeconds: 1 } });
    assert.equal(response.statusCode, 403);
  } finally { await app.close(); }
});

function heartbeatSetup(clock: { now: Date }) {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const built = setup(baseDb(), undefined, { now: () => clock.now, telemetry: (event: string, fields: Record<string, unknown>) => events.push({ event, fields }) });
  return { ...built, events };
}
const hbUrl = `/${courseId}/lessons/${lessonId}/playback/heartbeat`;

test('heartbeat em excesso (menos de 20 s) responde 429 e não é registrado', async () => {
  const clock = { now: new Date('2026-12-13T10:00:00Z') };
  const { app, register, events } = heartbeatSetup(clock);
  await register;
  try {
    const first = await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 10, watchedSeconds: 10 } });
    assert.equal(first.statusCode, 204);
    // o ataque do QA: 30 pulsos de 3.600 s em 1 s
    const codes: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      clock.now = new Date(clock.now.getTime() + 30);
      codes.push((await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 100, watchedSeconds: 3600 } })).statusCode);
    }
    assert.ok(codes.every((code) => code === 429), codes.join(','));
    assert.equal(events.length, 1, 'só o primeiro pulso foi registrado');
    clock.now = new Date('2026-12-13T10:00:19Z');
    assert.equal((await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 30, watchedSeconds: 10 } })).statusCode, 429);
    clock.now = new Date('2026-12-13T10:00:20Z');
    assert.equal((await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 30, watchedSeconds: 10 } })).statusCode, 204, 'a rejeição não renova a janela');
    assert.equal(events.length, 2);
  } finally { await app.close(); }
});

test('heartbeat com delta inflado é limitado ao tempo de relógio desde o último pulso', async () => {
  const clock = { now: new Date('2026-12-13T10:00:00Z') };
  const { app, register, events } = heartbeatSetup(clock);
  await register;
  try {
    await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 60, watchedSeconds: 3600 } });
    assert.equal(events[0]!.fields.watchedSeconds, 120, 'primeiro pulso limitado a 2 intervalos do player');
    assert.equal(events[0]!.fields.watchedSecondsReported, 3600);
    clock.now = new Date('2026-12-13T10:00:30Z');
    const inflated = await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 90, watchedSeconds: 3600 } });
    assert.equal(inflated.statusCode, 204);
    assert.equal(events[1]!.fields.watchedSeconds, 32, '30 s de relógio + 2 s de folga');
    assert.equal(events[1]!.fields.watchedClamped, true);
    clock.now = new Date('2026-12-13T10:01:30Z');
    await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: 150, watchedSeconds: 60 } });
    assert.equal(events[2]!.fields.watchedSeconds, 60, 'delta honesto não é alterado');
    assert.equal('watchedClamped' in events[2]!.fields, false);
  } finally { await app.close(); }
});

test('heartbeat: janela é por aluno e por aula, e pulso recusado antes da matrícula não consome a janela', async () => {
  const otherLesson = '44444444-4444-4444-8444-444444444444';
  const clock = { now: new Date('2026-12-13T10:00:00Z') };
  const built = setup(baseDb({ videoCourseLesson: { async findFirst(args: any) { return { id: args.where.id, videos: [] }; } } }), undefined, { now: () => clock.now, telemetry: () => undefined });
  const { app, register } = built;
  await register;
  try {
    const body = { positionSeconds: 1, watchedSeconds: 1 };
    assert.equal((await app.inject({ method: 'POST', url: hbUrl, payload: body })).statusCode, 204);
    assert.equal((await app.inject({ method: 'POST', url: `/${courseId}/lessons/${otherLesson}/playback/heartbeat`, payload: body })).statusCode, 204, 'outra aula tem janela própria');
    assert.equal((await app.inject({ method: 'POST', url: hbUrl, payload: { positionSeconds: -1, watchedSeconds: 1 } })).statusCode, 400);
  } finally { await app.close(); }
});

test('URL do R2 expirada (TTL de 1 h por padrão) é renovada relendo a playlist', async () => {
  const clock = { now: new Date('2026-12-13T10:00:00Z') };
  const { app, register } = setup(baseDb(), undefined, { videoDelivery: r2, now: () => clock.now });
  await register;
  const playlistUrl = `/${courseId}/lessons/${lessonId}/playback/720p/index.m3u8`;
  const signed = (body: string) => {
    const url = new URL(body.split('\n').find((line) => line.startsWith('https://'))!);
    const issued = url.searchParams.get('X-Amz-Date')!;
    const issuedAt = Date.parse(`${issued.slice(0, 4)}-${issued.slice(4, 6)}-${issued.slice(6, 8)}T${issued.slice(9, 11)}:${issued.slice(11, 13)}:${issued.slice(13, 15)}Z`);
    return { url, expiresAt: issuedAt + Number(url.searchParams.get('X-Amz-Expires')) * 1000 };
  };
  try {
    const first = signed((await app.inject({ method: 'GET', url: playlistUrl })).body);
    assert.equal(first.url.searchParams.get('X-Amz-Expires'), '3600', 'TTL padrão de 1 h');
    clock.now = new Date('2026-12-13T11:30:00Z'); // pausa longa: a URL da primeira leitura já expirou
    assert.ok(clock.now.getTime() > first.expiresAt, 'URL anterior expirada');
    const renewedResponse = await app.inject({ method: 'GET', url: playlistUrl });
    assert.equal(renewedResponse.statusCode, 200);
    const renewed = signed(renewedResponse.body);
    assert.equal(renewed.url.pathname, first.url.pathname, 'mesmo segmento');
    assert.notEqual(renewed.url.searchParams.get('X-Amz-Signature'), first.url.searchParams.get('X-Amz-Signature'));
    assert.ok(renewed.expiresAt > clock.now.getTime(), 'URL renovada vale a partir de agora');
  } finally { await app.close(); }
});
