import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { Readable } from 'node:stream';
import test from 'node:test';
import { AppError } from '../../../core/errors/app-error.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { studentVideoCoursesRoutes } from '../student-video-courses.routes.js';
import { InMemoryLessonProgressStore } from '../progress/lesson-progress.store.js';
import { createR2VideoDelivery } from '../storage/r2-video-delivery.js';
import { absoluteApiUrl } from '../services/public-api-url.js';
import { PLAYBACK_TOKEN_PARAM, redactPlaybackToken, signPlaybackToken, verifyPlaybackToken } from '../services/playback-token.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const lessonId = '22222222-2222-4222-8222-222222222222';
const otherLessonId = '44444444-4444-4444-8444-444444444444';
const studentId = '33333333-3333-4333-8333-333333333333';
const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres!!';
const config = { secret: SECRET, ttlSeconds: 900 };
const base = `/${courseId}/lessons/${lessonId}/playback`;

const r2 = createR2VideoDelivery({ accountId: '0123456789abcdef0123456789abcdef', bucket: 'videos-test', accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-test' });

function db(allowed = () => true) {
  const lesson = { id: lessonId, videos: [{ id: 'video-1', processingStatus: 'READY', uploadStatus: 'UPLOADED', outputKey: 'video-courses/v1/hls/master.m3u8' }] };
  return {
    student: { async findUnique(args: any) { return args.where.userId === 'user-1' ? { id: studentId } : null; } },
    sponsoredSeat: { async findMany() { return []; } },
    videoCourseEnrollment: { async findFirst() { return allowed() ? { startsAt: new Date('2026-01-01T00:00:00Z'), endsAt: null, course: { id: courseId, title: 'Curso', modules: [], teacher: null, monitor: null } } : null; }, async findMany() { return []; } },
    videoCourseLesson: { async findFirst(args: any) { return args.where.id === lessonId ? lesson : null; } },
  };
}

const PLAYLISTS: Record<string, string> = {
  'master.m3u8': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2120800\n720p/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=730400\n360p/index.m3u8\n',
  '720p/index.m3u8': '#EXTM3U\n#EXT-X-VERSION:3\nsegment-0000.ts\n#EXT-X-ENDLIST\n',
};

function build(options: { env?: Record<string, string | undefined>; delivery?: any; allowed?: () => boolean; clock?: { now: Date } } = {}) {
  const clock = options.clock ?? { now: new Date('2026-12-13T10:00:00Z') };
  const logs: string[] = [];
  const events: string[] = [];
  const app = Fastify();
  app.setErrorHandler(createErrorHandler((entry) => logs.push(JSON.stringify(entry))));
  const register = app.register(studentVideoCoursesRoutes, {
    progressStore: new InMemoryLessonProgressStore(),
    db: db(options.allowed) as never,
    storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'bucket-teste', VIDEO_PLAYBACK_TOKEN_SECRET: SECRET, ...(options.env ?? {}) },
    courseVideoStorage: { readStream: (key: string) => Readable.from([key.endsWith('.m3u8') ? (PLAYLISTS[key.replace('video-courses/v1/hls/', '')] ?? PLAYLISTS['720p/index.m3u8']!) : Buffer.from('segment')]) },
    // sem Authorization o middleware real recusaria: aqui ele sempre falha, então só o token pode autenticar
    auth: async (request: any) => {
      if (request.headers.authorization === 'Bearer sessao-valida') { request.user = { id: 'user-1', role: 'student' }; return; }
      throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão obrigatória.' });
    },
    videoDelivery: options.delivery ?? null,
    now: () => clock.now,
    telemetry: (event: string, fields: Record<string, unknown>) => events.push(JSON.stringify({ event, ...fields })),
  } as never);
  return { app, register, logs, events, clock };
}
const bearer = { authorization: 'Bearer sessao-valida' };
const tokenFor = (lesson = lessonId, at = new Date('2026-12-13T10:00:00Z')) => signPlaybackToken(config, { userId: 'user-1', courseId, lessonId: lesson }, at);

test('GET /playback devolve nativePlaybackUrl com token curto e playbackUrl sem token', async () => {
  const { app, register } = build();
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: base, headers: { ...bearer, host: 'api.exemplo.com' } });
    assert.equal(response.statusCode, 200, response.body);
    const data = response.json().data;
    assert.ok(!data.playbackUrl.includes(`${PLAYBACK_TOKEN_PARAM}=`), 'o caminho do hls.js não leva token na URL');
    const native = new URL(data.nativePlaybackUrl);
    const claims = verifyPlaybackToken(SECRET, native.searchParams.get(PLAYBACK_TOKEN_PARAM)!, new Date('2026-12-13T10:00:00Z'));
    assert.deepEqual({ userId: claims.userId, courseId: claims.courseId, lessonId: claims.lessonId }, { userId: 'user-1', courseId, lessonId });
    assert.equal(claims.expiresAt, Math.floor(new Date('2026-12-13T10:15:00Z').getTime() / 1000), 'validade de minutos');
  } finally { await app.close(); }
});

test('sem VIDEO_PLAYBACK_TOKEN_SECRET o recurso fica desligado (sem nativePlaybackUrl, token ignorado)', async () => {
  const { app, register } = build({ env: { VIDEO_PLAYBACK_TOKEN_SECRET: undefined } });
  await register;
  try {
    const response = await app.inject({ method: 'GET', url: base, headers: { ...bearer, host: 'api.exemplo.com' } });
    assert.equal('nativePlaybackUrl' in response.json().data, false);
    const viaToken = await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${tokenFor()}` });
    assert.equal(viaToken.statusCode, 401);
  } finally { await app.close(); }
});

test('HLS nativo: playlist com token válido → 200 sem Authorization; filhas herdam token novo; segmentos do R2 vão sem token e sem cookie', async () => {
  const { app, register, clock } = build({ delivery: r2 });
  await register;
  try {
    clock.now = new Date('2026-12-13T10:05:00Z');
    const master = await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${tokenFor()}`, headers: { host: 'api.exemplo.com' } });
    assert.equal(master.statusCode, 200, master.body);
    assert.equal(master.headers['set-cookie'], undefined, 'sem cookie');
    assert.equal(master.headers['referrer-policy'], 'no-referrer');
    const child = master.body.split('\n').find((line) => line.includes('720p/index.m3u8'))!;
    const renewed = new URL(child, 'https://api.exemplo.com').searchParams.get('pt')!;
    assert.ok(renewed, 'playlist-filha recebe token');
    assert.ok(verifyPlaybackToken(SECRET, renewed, clock.now).expiresAt > Math.floor(clock.now.getTime() / 1000) + 800, 'token renovado a partir de agora');
    // a playlist-filha abre com o token renovado, também sem Authorization
    const variant = await app.inject({ method: 'GET', url: child.replace(/^(https?:\/\/[^/]+)?\/api\/v1\/student\/courses/, '') });
    assert.equal(variant.statusCode, 200, variant.body);
    const segment = variant.body.split('\n').find((line) => line.endsWith('segment-0000.ts') || line.includes('segment-0000.ts'))!;
    assert.match(segment, /^https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com\//);
    assert.ok(!segment.includes('pt='), 'segmento do R2 sem token da API');
    assert.equal(variant.headers['set-cookie'], undefined);
  } finally { await app.close(); }
});

test('HLS nativo: sem R2, segmento servido pelo proxy aceita o token herdado e responde sem cookie', async () => {
  const { app, register } = build();
  await register;
  try {
    const variant = await app.inject({ method: 'GET', url: `${base}/720p/index.m3u8?pt=${tokenFor()}`, headers: { host: 'api.exemplo.com' } });
    const line = variant.body.split('\n').find((item) => item.includes('segment-0000.ts'))!;
    assert.match(line, /\?pt=v1\./);
    const segment = await app.inject({ method: 'GET', url: line.replace(/^(https?:\/\/[^/]+)?\/api\/v1\/student\/courses/, '') });
    assert.equal(segment.statusCode, 200);
    assert.equal(segment.headers['set-cookie'], undefined);
  } finally { await app.close(); }
});

test('token expirado → 401; de outra aula → 403; assinatura adulterada → 401; sem token e sem sessão → 401', async () => {
  const { app, register, clock } = build();
  await register;
  try {
    const minted = tokenFor();
    clock.now = new Date('2026-12-13T10:14:59Z');
    assert.equal((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${minted}` })).statusCode, 200);
    clock.now = new Date('2026-12-13T10:15:01Z');
    const expired = await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${minted}` });
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.json().error.code, 'VIDEO_PLAYBACK_TOKEN_INVALID');
    clock.now = new Date('2026-12-13T10:00:30Z');
    const otherLesson = await app.inject({ method: 'GET', url: `/${courseId}/lessons/${otherLessonId}/playback/master.m3u8?pt=${minted}` });
    assert.equal(otherLesson.statusCode, 403);
    const otherCourse = await app.inject({ method: 'GET', url: `/55555555-5555-4555-8555-555555555555/lessons/${lessonId}/playback/master.m3u8?pt=${minted}` });
    assert.equal(otherCourse.statusCode, 403);
    const forged = `${minted.slice(0, -4)}AAAA`;
    assert.equal((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${forged}` })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=lixo` })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: `${base}/master.m3u8` })).statusCode, 401);
  } finally { await app.close(); }
});

test('o token vale só para ler playlists/segmentos: não abre /playback, heartbeat nem outras rotas, e a matrícula continua sendo revalidada', async () => {
  let enrolled = true;
  const { app, register } = build({ allowed: () => enrolled });
  await register;
  try {
    const t = tokenFor();
    assert.equal((await app.inject({ method: 'GET', url: `${base}?pt=${t}` })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: `${base}/heartbeat?pt=${t}`, payload: { positionSeconds: 1, watchedSeconds: 1 } })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: `/?pt=${t}` })).statusCode, 401);
    assert.equal((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${t}` })).statusCode, 200);
    enrolled = false;
    assert.equal((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${t}` })).statusCode, 404, 'matrícula revogada derruba o token');
  } finally { await app.close(); }
});

test('o token nunca aparece em log, telemetria nem corpo de erro (inclusive nos erros 401/403/404)', async () => {
  const captured: string[] = [];
  const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const level of ['log', 'info', 'warn', 'error'] as const) console[level] = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  const { app, register, logs, events, clock } = build({ delivery: r2 });
  try {
    await register;
    const minted = tokenFor();
    const bodies: string[] = [];
    bodies.push((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${minted}` })).body.replace(/\?pt=[^\s"]+/g, '')); // a playlist legitimamente carrega tokens para o player
    bodies.push((await app.inject({ method: 'GET', url: `/${courseId}/lessons/${otherLessonId}/playback/master.m3u8?pt=${minted}` })).body);
    bodies.push((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${minted}x` })).body);
    clock.now = new Date('2026-12-13T11:00:00Z');
    bodies.push((await app.inject({ method: 'GET', url: `${base}/master.m3u8?pt=${minted}` })).body);
    const everything = [...captured, ...logs, ...events, ...bodies].join('\n');
    assert.ok(!everything.includes(minted), 'token íntegro vazou');
    assert.ok(!everything.includes(minted.split('.')[2]!), 'assinatura do token vazou');
    assert.ok(logs.length >= 3 && logs.every((line) => !line.includes('v1.')), 'erros foram logados, mas sem o token');
    assert.ok(logs.some((line) => line.includes('pt=[REDACTED]')));
  } finally {
    Object.assign(console, originals);
    await app.close();
  }
});

test('redactPlaybackToken troca o valor de pt em URLs e linhas de texto', () => {
  assert.equal(redactPlaybackToken('/a/b?x=1&pt=v1.abc.def&y=2'), '/a/b?x=1&pt=[REDACTED]&y=2');
  assert.equal(redactPlaybackToken('/a/b?pt=v1.abc.def'), '/a/b?pt=[REDACTED]');
  assert.equal(redactPlaybackToken('/a/b?x=1'), '/a/b?x=1');
});

test('PUBLIC_API_URL define a origem das URLs mesmo com Host diferente; sem ela vale o Host', async () => {
  const withPublic = build({ env: { PUBLIC_API_URL: 'https://api.meumonitoria.com.br/' } });
  await withPublic.register;
  try {
    const response = await withPublic.app.inject({ method: 'GET', url: base, headers: { ...bearer, host: 'servico-abc-uc.a.run.app' } });
    const data = response.json().data;
    assert.match(data.playbackUrl, /^https:\/\/api\.meumonitoria\.com\.br\/api\/v1\/student\/courses\/.+\/playback\/master\.m3u8$/);
    assert.match(data.nativePlaybackUrl, /^https:\/\/api\.meumonitoria\.com\.br\/api\/v1\/student\/courses\/.+\/playback\/master\.m3u8\?pt=v1\./);
    assert.ok(!JSON.stringify(data).includes('run.app'));
  } finally { await withPublic.app.close(); }
  const withoutPublic = build();
  await withoutPublic.register;
  try {
    const data = (await withoutPublic.app.inject({ method: 'GET', url: base, headers: { ...bearer, host: 'servico-abc-uc.a.run.app' } })).json().data;
    assert.match(data.playbackUrl, /^http:\/\/servico-abc-uc\.a\.run\.app\/api\/v1\/student\/courses\//, 'comportamento atual: protocolo + Host da requisição');
  } finally { await withoutPublic.app.close(); }
});

test('absoluteApiUrl: PUBLIC_API_URL com caminho base, inválida ou ausente', () => {
  const request = { protocol: 'https', headers: { host: 'reserva.exemplo.com' } };
  assert.equal(absoluteApiUrl(request, '/api/v1/x', 'https://api.exemplo.com'), 'https://api.exemplo.com/api/v1/x');
  assert.equal(absoluteApiUrl(request, '/api/v1/x', 'https://api.exemplo.com/base/'), 'https://api.exemplo.com/base/api/v1/x');
  assert.equal(absoluteApiUrl(request, '/api/v1/x', ''), 'https://reserva.exemplo.com/api/v1/x');
  assert.equal(absoluteApiUrl(request, '/api/v1/x', undefined), 'https://reserva.exemplo.com/api/v1/x');
  assert.throws(() => absoluteApiUrl(request, '/api/v1/x', 'ftp://x'), /./);
  assert.throws(() => absoluteApiUrl({ protocol: 'https', headers: {} }, '/p'), /./);
});
