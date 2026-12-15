/**
 * Sessão única do aluno — integração HTTP com Redis REAL local (SESSION_TEST_REDIS_URL; sem a env o teste é pulado).
 * App Fastify com as peças de produção: authMiddleware, rota /auth/login + /auth/logout, renovação por cookie (hook) e POST /auth/refresh,
 * rotas de vídeo do aluno (heartbeat, playback e link ?pt=). Supabase é dublê (tokens fictícios); nenhum dado de cliente real.
 * Critérios: A1, A2, A3, A4, A5, A9 e R7 da spec sessao-unica-aluno-20261215.
 * `revoke: true` imita o hmg/prod com STUDENT_SINGLE_SESSION_REVOKE_OTHERS: o login novo chama signOut('others') e o Supabase passa a recusar o
 * getUser e o refresh das sessões revogadas (achado do QA 2 no hmg 00074: só a 1ª chamada vinha SESSION_REPLACED).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { Redis } from 'ioredis';
import { supabaseAuth } from '../../../lib/supabase.js';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import { createSessionRefresh } from '../../../middleware/session-refresh.hook.js';
import { createErrorHandler } from '../../errors/error-handler.js';
import { authRoutes } from '../../../routes/auth.routes.js';
import { configureStudentSessionGuard, StudentSessionGuard } from '../student-active-session.js';
import { studentVideoCoursesRoutes } from '../../../modules/video-courses/student-video-courses.routes.js';
import { InMemoryLessonProgressStore } from '../../../modules/video-courses/progress/lesson-progress.store.js';
import { decodeFakeJwt, fakeJwt } from './session-test-helpers.js';

const REDIS_URL = process.env.SESSION_TEST_REDIS_URL;
const skip = REDIS_URL ? false : 'defina SESSION_TEST_REDIS_URL (Redis local) para rodar';
const ORIGIN = 'https://www.meumonitoria.com.br';
const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres!!';
const courseId = '11111111-1111-4111-8111-111111111111';
const lessonId = '22222222-2222-4222-8222-222222222222';

type Account = { id: string; role: 'student' | 'teacher' };

async function buildApp(t: test.TestContext, options: { redis: Redis; clock: { now: number }; revoke?: boolean; sameSecondLogins?: boolean; raceDelays?: boolean }) {
  const accounts = new Map<string, Account>(); // e-mail → conta
  const refreshTokens = new Map<string, { userId: string; sessionId: string; authTime: number; role: string }>();
  let loginSeq = 0;
  const revokedOthers: string[] = [];
  const sessionsByUser = new Map<string, Set<string>>();
  const revokedSessions = new Set<string>();
  const logs: Array<Record<string, unknown>> = [];

  const guard = new StudentSessionGuard({
    redis: options.redis, environment: 'sandbox', now: () => options.clock.now,
    log: (_message, details) => logs.push(details),
    onReplaced: async (claims, accessToken) => {
      revokedOthers.push(claims.sessionId);
      if (options.revoke) await supabaseAuth.auth.admin.signOut(accessToken, 'others');
    },
  });
  configureStudentSessionGuard(guard);
  t.after(() => configureStudentSessionGuard(null));

  // Latência aleatória do Supabase (0–25 ms) para os logins paralelos se intercalarem de verdade (criar sessão, revogar as outras).
  const jitter = () => (options.raceDelays ? new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 25))) : Promise.resolve());
  const issue = (session: { userId: string; sessionId: string; authTime: number; role: string }) => {
    const iat = Math.floor(options.clock.now / 1000);
    const accessToken = fakeJwt({ sub: session.userId, sessionId: session.sessionId, authTime: session.authTime, role: session.role, iat, exp: iat + 3600 });
    const refreshToken = `rt-${randomUUID()}`;
    refreshTokens.set(refreshToken, session);
    const sids = sessionsByUser.get(session.userId) ?? new Set<string>(); sids.add(session.sessionId); sessionsByUser.set(session.userId, sids);
    return { accessToken, refreshToken, expiresIn: 3600 };
  };

  // Dublês do Supabase: login por senha, getUser (papel do app_metadata) e signOut.
  t.mock.method(supabaseAuth.auth, 'signInWithPassword', async ({ email }: { email: string }) => {
    const account = accounts.get(email);
    await jitter();
    if (!account) return { data: { user: null, session: null }, error: { message: 'Invalid login credentials', status: 400 } };
    loginSeq += 1;
    const session = { userId: account.id, sessionId: randomUUID(), authTime: Math.floor(options.clock.now / 1000) + (options.sameSecondLogins ? 0 : loginSeq), role: account.role };
    const issued = issue(session);
    return { data: { user: { id: account.id, email, app_metadata: { role: account.role } }, session: { access_token: issued.accessToken, refresh_token: issued.refreshToken, expires_in: 3600 } }, error: null };
  });
  t.mock.method(supabaseAuth.auth, 'getUser', async (token: string) => {
    const claims = decodeFakeJwt(token);
    if (claims.session_id && revokedSessions.has(claims.session_id)) {
      return { data: { user: null }, error: { name: 'AuthApiError', message: 'Session from session_id claim in JWT does not exist', status: 403, code: 'session_not_found' } };
    }
    return { data: { user: { id: claims.sub, email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { role: claims.app_metadata?.role } } }, error: null };
  });
  t.mock.method(supabaseAuth.auth.admin, 'signOut', async (token: string, scope?: string) => {
    await jitter();
    const claims = decodeFakeJwt(token);
    // como o GoTrue: revoga TODAS as outras sessões do usuário que existem neste instante (inclusive uma recém-criada por login paralelo)
    if (scope === 'others') for (const sid of sessionsByUser.get(claims.sub) ?? []) if (sid !== claims.session_id) revokedSessions.add(sid);
    return { data: null, error: null };
  });

  const sessionRefresh = createSessionRefresh({
    refresh: async (refreshToken) => {
      const session = refreshTokens.get(refreshToken);
      if (!session || revokedSessions.has(session.sessionId)) return null;
      refreshTokens.delete(refreshToken); // rotação, como o Supabase
      return issue(session); // mesmo session_id e mesma hora de login
    },
    isOriginAllowed: (origin) => origin === ORIGIN, now: () => options.clock.now, log: () => undefined,
    checkSession: async (accessToken) => (await guard.check(accessToken)).allowed,
    isReplacedSession: (accessToken) => guard.wasReplaced(accessToken),
  });

  const app = Fastify({ trustProxy: true });
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(rateLimit, { max: 1_000, timeWindow: '1 minute' });
  app.setErrorHandler(createErrorHandler(() => undefined));
  app.addHook('onRequest', sessionRefresh.hook);
  app.post('/api/v1/auth/refresh', sessionRefresh.refreshRoute);
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  app.get('/api/v1/student/dashboard', { onRequest: authMiddleware }, async (request) => ({ userId: request.user!.id }));
  app.get('/api/v1/teachers/me', { onRequest: authMiddleware }, async (request) => ({ userId: request.user!.id }));

  const videoDb = {
    student: { async findUnique(args: any) { return { id: `student-of-${args.where.userId}` }; } },
    videoCourseEnrollment: { async findFirst() { return { startsAt: new Date('2026-01-01T00:00:00Z'), endsAt: null, course: { id: courseId, title: 'Curso', modules: [], teacher: null, monitor: null } }; }, async findMany() { return []; } },
    videoCourseLesson: { async findFirst() { return { id: lessonId, durationSeconds: 600, videos: [{ id: 'video-1', processingStatus: 'READY', uploadStatus: 'UPLOADED', outputKey: 'video-courses/v1/hls/master.m3u8' }] }; } },
    videoCourseLessonProgress: { async findMany() { return []; } },
  };
  await app.register(studentVideoCoursesRoutes, {
    prefix: '/api/v1/student/courses',
    progressStore: new InMemoryLessonProgressStore(), db: videoDb as never,
    storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'bucket-teste', VIDEO_PLAYBACK_TOKEN_SECRET: SECRET },
    courseVideoStorage: { readStream: () => Readable.from(['#EXTM3U\n#EXT-X-VERSION:3\nsegment-0000.ts\n#EXT-X-ENDLIST\n']) },
    videoDelivery: null, now: () => new Date(options.clock.now), telemetry: () => undefined,
  } as never);

  const login = async (email: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'senha-de-teste-123' }, headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(response.statusCode, 200, response.body);
    const refresh = response.cookies.find((item) => item.name === 'mm_refresh_token')!.value;
    return { access: response.json().data.accessToken as string, refresh };
  };
  const get = (url: string, access: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${access}` } });
  const refreshRoute = (refresh: string) => app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { origin: ORIGIN, cookie: `mm_refresh_token=${refresh}`, 'x-forwarded-proto': 'https' } });
  const addAccount = (role: Account['role']) => { const email = `${role}-${randomUUID()}@exemplo.test`; const id = randomUUID(); accounts.set(email.toLowerCase(), { id, role }); return { email, id }; };
  const refreshWithCookies = (refresh: string, access?: string) => app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { origin: ORIGIN, cookie: `mm_refresh_token=${refresh}${access ? `; mm_access_token=${access}` : ''}`, 'x-forwarded-proto': 'https' } });
  return { app, login, get, refreshRoute, refreshWithCookies, addAccount, revokedOthers, revokedSessions, logs, guard, issue };
}

const code = (response: { json(): any }) => { const body = response.json(); return typeof body.error === 'string' ? body.error : body.error?.code; };

test('sessão única do aluno com Redis real', { skip }, async (t) => {
  const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: 1 });
  const clock = { now: Date.UTC(2026, 11, 15, 20, 0, 0) };
  const ctx = await buildApp(t, { redis, clock });
  const keysToClean: string[] = [];
  t.after(async () => { if (keysToClean.length) await redis.del(...keysToClean); await redis.quit(); });

  await t.test('A1: login A → login B → token A dá 401 SESSION_REPLACED, token B funciona, refresh com o cookie A falha e limpa os cookies', async () => {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id));
    const a = await ctx.login(aluno.email);
    assert.equal((await ctx.get('/api/v1/student/dashboard', a.access)).statusCode, 200);
    const b = await ctx.login(aluno.email);
    const old = await ctx.get('/api/v1/student/dashboard', a.access);
    assert.equal(old.statusCode, 401);
    assert.equal(code(old), 'SESSION_REPLACED');
    assert.match(old.json().error.message, /acessada em outro dispositivo/);
    assert.equal((await ctx.get('/api/v1/student/dashboard', b.access)).statusCode, 200);
    const refreshA = await ctx.refreshRoute(a.refresh);
    assert.equal(refreshA.statusCode, 401);
    assert.equal(code(refreshA), 'SESSION_REPLACED');
    assert.deepEqual(refreshA.cookies.map((item) => [item.name, item.maxAge]).sort(), [['mm_access_token', 0], ['mm_refresh_token', 0]]);
    // renovação transparente (hook): só o cookie de refresh A → rota protegida responde SESSION_REPLACED e limpa os cookies
    const a2 = ctx.issue({ ...decodeSession(a.access) });
    const viaHook = await ctx.app.inject({ method: 'GET', url: '/api/v1/student/dashboard', headers: { cookie: `mm_refresh_token=${a2.refreshToken}`, 'sec-fetch-site': 'same-site', 'x-forwarded-proto': 'https' } });
    assert.equal(viaHook.statusCode, 401);
    assert.equal(code(viaHook), 'SESSION_REPLACED');
    assert.ok(viaHook.cookies.some((item) => item.name === 'mm_refresh_token' && item.maxAge === 0));
    assert.equal((await ctx.refreshRoute(b.refresh)).statusCode, 200, 'refresh da sessão ativa continua');
    assert.equal(JSON.parse((await redis.get(ctx.guard.key(aluno.id)))!).sid, decodeFakeJwt(b.access).session_id);
    assert.ok(ctx.revokedOthers.includes(decodeFakeJwt(b.access).session_id!), 'login novo revoga as outras sessões no Supabase');
    assert.ok(ctx.logs.some((log) => log.metric === 'session_replaced'));
  });

  await t.test('A2: professor com dois logins segue com as duas sessões', async () => {
    const professor = ctx.addAccount('teacher'); keysToClean.push(ctx.guard.key(professor.id));
    const a = await ctx.login(professor.email);
    const b = await ctx.login(professor.email);
    assert.equal((await ctx.get('/api/v1/teachers/me', a.access)).statusCode, 200);
    assert.equal((await ctx.get('/api/v1/teachers/me', b.access)).statusCode, 200);
    assert.equal((await ctx.refreshRoute(a.refresh)).statusCode, 200);
    assert.equal(await redis.exists(ctx.guard.key(professor.id)), 0, 'nada gravado para professor');
  });

  await t.test('A3: refresh normal da sessão ativa por mais de 1 h simulada (4 trocas de 25 min)', async () => {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id));
    let { access, refresh } = await ctx.login(aluno.email);
    const sid = decodeFakeJwt(access).session_id;
    for (let round = 0; round < 4; round += 1) {
      clock.now += 25 * 60_000;
      const response = await ctx.refreshRoute(refresh);
      assert.equal(response.statusCode, 200, `troca ${round + 1}`);
      access = response.json().data.accessToken; refresh = response.cookies.find((item) => item.name === 'mm_refresh_token')!.value;
      assert.equal(decodeFakeJwt(access).session_id, sid);
      assert.equal((await ctx.get('/api/v1/student/dashboard', access)).statusCode, 200);
    }
  });

  await t.test('A9: aluno já logado antes do deploy (sem registro) não cai; o 1º pedido registra; depois um login novo derruba', async () => {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id));
    const legacy = ctx.issue({ userId: aluno.id, sessionId: randomUUID(), authTime: Math.floor(clock.now / 1000) - 86_400, role: 'student' });
    assert.equal(await redis.exists(ctx.guard.key(aluno.id)), 0);
    assert.equal((await ctx.get('/api/v1/student/dashboard', legacy.accessToken)).statusCode, 200);
    assert.equal(JSON.parse((await redis.get(ctx.guard.key(aluno.id)))!).sid, decodeFakeJwt(legacy.accessToken).session_id);
    const fresh = await ctx.login(aluno.email);
    clock.now += 6_000; // passa o cache positivo de 5 s
    assert.equal(code(await ctx.get('/api/v1/student/dashboard', legacy.accessToken)), 'SESSION_REPLACED');
    assert.equal((await ctx.get('/api/v1/student/dashboard', fresh.access)).statusCode, 200);
  });

  await t.test('A5: heartbeat, playback e link ?pt= de sessão substituída → 401 SESSION_REPLACED; da sessão ativa → 200', async () => {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id));
    const a = await ctx.login(aluno.email);
    const base = `/api/v1/student/courses/${courseId}/lessons/${lessonId}/playback`;
    const playbackA = await ctx.get(base, a.access);
    assert.equal(playbackA.statusCode, 200, playbackA.body);
    const nativeA = new URL(playbackA.json().data.nativePlaybackUrl);
    const ptPath = `${nativeA.pathname}${nativeA.search}`;
    assert.equal((await ctx.app.inject({ method: 'GET', url: ptPath })).statusCode, 200, 'link pt da sessão ativa toca');
    const b = await ctx.login(aluno.email);
    const heartbeat = await ctx.app.inject({ method: 'POST', url: `${base}/heartbeat`, headers: { authorization: `Bearer ${a.access}` }, payload: { positionSeconds: 30, watchedSeconds: 30 } });
    assert.equal(heartbeat.statusCode, 401);
    assert.equal(code(heartbeat), 'SESSION_REPLACED');
    assert.equal(code(await ctx.get(base, a.access)), 'SESSION_REPLACED');
    const viaPt = await ctx.app.inject({ method: 'GET', url: ptPath });
    assert.equal(viaPt.statusCode, 401);
    assert.equal(code(viaPt), 'SESSION_REPLACED');
    const playbackB = await ctx.get(base, b.access);
    assert.equal(playbackB.statusCode, 200);
    const nativeB = new URL(playbackB.json().data.nativePlaybackUrl);
    assert.equal((await ctx.app.inject({ method: 'GET', url: `${nativeB.pathname}${nativeB.search}` })).statusCode, 200);
  });

  await t.test('A7 (lado do backend): duas abas renovam juntas com o MESMO cookie → as duas recebem a mesma sessão, nenhuma cai', async () => {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id));
    const a = await ctx.login(aluno.email);
    const [tab1, tab2] = await Promise.all([ctx.refreshRoute(a.refresh), ctx.refreshRoute(a.refresh)]);
    assert.equal(tab1.statusCode, 200); assert.equal(tab2.statusCode, 200);
    assert.equal(tab1.json().data.accessToken, tab2.json().data.accessToken, 'troca em voo único: mesmo token para as duas abas');
    assert.equal((await ctx.get('/api/v1/student/dashboard', tab2.json().data.accessToken)).statusCode, 200);
    assert.equal((await ctx.get('/api/v1/student/dashboard', a.access)).statusCode, 200, 'token anterior da mesma sessão continua válido até vencer');
  });

  await t.test('R7: logout apaga a sessão ativa só se for a do logout', async () => {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id));
    const a = await ctx.login(aluno.email);
    const b = await ctx.login(aluno.email);
    await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { authorization: `Bearer ${a.access}`, 'x-forwarded-proto': 'https' } });
    assert.equal(JSON.parse((await redis.get(ctx.guard.key(aluno.id)))!).sid, decodeFakeJwt(b.access).session_id, 'logout da sessão derrubada não mexe na ativa');
    await ctx.app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { authorization: `Bearer ${b.access}`, 'x-forwarded-proto': 'https' } });
    assert.equal(await redis.exists(ctx.guard.key(aluno.id)), 0);
  });
});

test('revogação no Supabase (hmg/prod): TODA chamada do token derrubado responde SESSION_REPLACED até o JWT vencer', { skip }, async (t) => {
  const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: 1 });
  const clock = { now: Date.UTC(2026, 11, 15, 21, 0, 0) };
  const ctx = await buildApp(t, { redis, clock, revoke: true });
  const keysToClean: string[] = [];
  const track = (userId: string) => keysToClean.push(ctx.guard.key(userId), ctx.guard.replacedKey(userId));
  t.after(async () => { if (keysToClean.length) await redis.del(...keysToClean); await redis.quit(); });
  const sid = (access: string) => decodeFakeJwt(access).session_id!;

  await t.test('sequencial: A já usado (cache de 60 s quente) → login B → 6 chamadas seguidas de A: todas SESSION_REPLACED; B segue 200', async () => {
    const aluno = ctx.addAccount('student'); track(aluno.id);
    const a = await ctx.login(aluno.email);
    assert.equal((await ctx.get('/api/v1/student/dashboard', a.access)).statusCode, 200);
    const b = await ctx.login(aluno.email);
    assert.ok(ctx.revokedSessions.has(sid(a.access)), 'o dublê revogou a sessão A no Supabase');
    for (let call = 1; call <= 6; call += 1) {
      const response = await ctx.get(call % 2 ? '/api/v1/student/dashboard' : `/api/v1/student/courses/${courseId}/lessons/${lessonId}/playback`, a.access);
      assert.equal(response.statusCode, 401, `chamada ${call}`);
      assert.equal(code(response), 'SESSION_REPLACED', `chamada ${call}`);
    }
    assert.equal((await ctx.get('/api/v1/student/dashboard', b.access)).statusCode, 200);
  });

  await t.test('paralelo: 8 chamadas simultâneas de A depois do login B → todas SESSION_REPLACED', async () => {
    const aluno = ctx.addAccount('student'); track(aluno.id);
    const a = await ctx.login(aluno.email);
    assert.equal((await ctx.get('/api/v1/student/dashboard', a.access)).statusCode, 200);
    await ctx.login(aluno.email);
    const responses = await Promise.all(Array.from({ length: 8 }, () => ctx.get('/api/v1/student/dashboard', a.access)));
    assert.deepEqual(responses.map(code), Array(8).fill('SESSION_REPLACED'));
    const again = await Promise.all(Array.from({ length: 4 }, () => ctx.get('/api/v1/student/dashboard', a.access)));
    assert.deepEqual(again.map(code), Array(4).fill('SESSION_REPLACED'), 'segunda leva também');
  });

  await t.test('A sem nenhuma chamada antes do login B: a 1ª já é SESSION_REPLACED (Bearer e cookie)', async () => {
    const aluno = ctx.addAccount('student'); track(aluno.id);
    const a = await ctx.login(aluno.email);
    await ctx.login(aluno.email);
    const first = await ctx.get('/api/v1/student/dashboard', a.access);
    assert.equal(first.statusCode, 401);
    assert.equal(code(first), 'SESSION_REPLACED');
    assert.match(first.json().error.message, /acessada em outro dispositivo/);
    const viaCookie = await ctx.app.inject({ method: 'GET', url: '/api/v1/student/dashboard', headers: { cookie: `mm_access_token=${a.access}`, 'sec-fetch-site': 'same-site', 'x-forwarded-proto': 'https' } });
    assert.equal(code(viaCookie), 'SESSION_REPLACED');
  });

  await t.test('/auth/refresh com os cookies antigos (refresh A recusado pelo Supabase) → 401 SESSION_REPLACED e limpa os cookies; o de B renova', async () => {
    const aluno = ctx.addAccount('student'); track(aluno.id);
    const a = await ctx.login(aluno.email);
    const b = await ctx.login(aluno.email);
    for (let call = 1; call <= 2; call += 1) {
      const refreshA = await ctx.refreshWithCookies(a.refresh, a.access);
      assert.equal(refreshA.statusCode, 401, `refresh ${call}`);
      assert.equal(code(refreshA), 'SESSION_REPLACED', `refresh ${call}`);
      assert.deepEqual(refreshA.cookies.map((item) => [item.name, item.maxAge]).sort(), [['mm_access_token', 0], ['mm_refresh_token', 0]]);
    }
    assert.equal((await ctx.refreshWithCookies(b.refresh, b.access)).statusCode, 200);
  });

  await t.test('3ª sessão nunca registrada, revogada junto pelo signOut(others) → SESSION_REPLACED', async () => {
    const aluno = ctx.addAccount('student'); track(aluno.id);
    const a = await ctx.login(aluno.email);
    const tablet = ctx.issue({ userId: aluno.id, sessionId: randomUUID(), authTime: decodeSession(a.access).authTime, role: 'student' });
    await ctx.login(aluno.email);
    assert.equal(code(await ctx.get('/api/v1/student/dashboard', tablet.accessToken)), 'SESSION_REPLACED');
    assert.equal(code(await ctx.get('/api/v1/student/dashboard', a.access)), 'SESSION_REPLACED');
  });

  await t.test('depois que o JWT antigo vence: 401 genérico (sessão expirada); token inválido de verdade continua UNAUTHENTICATED', async () => {
    const aluno = ctx.addAccount('student'); track(aluno.id);
    const a = await ctx.login(aluno.email);
    await ctx.login(aluno.email);
    assert.equal(code(await ctx.get('/api/v1/student/dashboard', a.access)), 'SESSION_REPLACED');
    clock.now += 3_601_000;
    assert.equal(code(await ctx.get('/api/v1/student/dashboard', a.access)), 'UNAUTHENTICATED');
    const outro = ctx.addAccount('student'); track(outro.id);
    const forjado = fakeJwt({ sub: outro.id, sessionId: randomUUID(), authTime: Math.floor(clock.now / 1000), role: 'student' });
    ctx.revokedSessions.add(decodeFakeJwt(forjado).session_id!);
    assert.equal(code(await ctx.get('/api/v1/student/dashboard', forjado)), 'UNAUTHENTICATED', 'sem troca registrada: 401 genérico');
  });
});

test('dois logins no MESMO segundo (amr.timestamp igual, achado do QA 2 no hmg 00076): o 2º login vence sempre, sem pingue-pongue', { skip }, async (t) => {
  const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: 1 });
  const clock = { now: Date.UTC(2026, 11, 15, 22, 0, 0) };
  const ctx = await buildApp(t, { redis, clock, revoke: true, sameSecondLogins: true });
  const keysToClean: string[] = [];
  t.after(async () => { if (keysToClean.length) await redis.del(...keysToClean); await redis.quit(); });
  for (let round = 1; round <= 5; round += 1) {
    const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id), ctx.guard.replacedKey(aluno.id));
    const a = await ctx.login(aluno.email);
    if (round % 2 === 0) assert.equal((await ctx.get('/api/v1/student/dashboard', a.access)).statusCode, 200, `rodada ${round}: A em uso antes`);
    const b = await ctx.login(aluno.email);
    assert.equal(decodeSession(a.access).authTime, decodeSession(b.access).authTime, 'mesmo segundo');
    for (let call = 1; call <= 3; call += 1) {
      assert.equal(code(await ctx.get('/api/v1/student/dashboard', a.access)), 'SESSION_REPLACED', `rodada ${round}, chamada ${call} de A`);
      assert.equal((await ctx.get('/api/v1/student/dashboard', b.access)).statusCode, 200, `rodada ${round}, chamada ${call} de B`);
    }
    assert.equal(JSON.parse((await redis.get(ctx.guard.key(aluno.id)))!).sid, decodeFakeJwt(b.access).session_id);
  }
});

for (const parallel of [2, 3]) {
  test(`${parallel} logins REALMENTE paralelos (achado do QA 2, hmg 00078): em 10 rodadas sobra exatamente 1 sessão viva, a ativa no Redis; as outras SESSION_REPLACED`, { skip }, async (t) => {
    const redis = new Redis(REDIS_URL!, { maxRetriesPerRequest: 1 });
    const clock = { now: Date.UTC(2026, 11, 15, 23, 0, 0) };
    const ctx = await buildApp(t, { redis, clock, revoke: true, sameSecondLogins: true, raceDelays: true });
    const keysToClean: string[] = [];
    t.after(async () => { if (keysToClean.length) await redis.del(...keysToClean); await redis.quit(); });
    for (let round = 1; round <= 10; round += 1) {
      const aluno = ctx.addAccount('student'); keysToClean.push(ctx.guard.key(aluno.id), ctx.guard.replacedKey(aluno.id), ctx.guard.loginLockKey(aluno.email));
      // sessão anterior já registrada: assim CADA login paralelo derruba alguém e chama signOut('others') (cenário da revogação cruzada)
      const previous = await ctx.login(aluno.email);
      const logins = await Promise.all(Array.from({ length: parallel }, () => ctx.login(aluno.email)));
      const all = [previous, ...logins];
      const responses = await Promise.all(all.map((session) => ctx.get('/api/v1/student/dashboard', session.access)));
      const alive = all.filter((_, index) => responses[index]!.statusCode === 200);
      assert.equal(alive.length, 1, `rodada ${round}: vivas = ${alive.length} (${responses.map(code).join(', ')})`);
      assert.equal(decodeFakeJwt(alive[0]!.access).session_id, JSON.parse((await redis.get(ctx.guard.key(aluno.id)))!).sid, `rodada ${round}: a viva é a ativa no Redis`);
      assert.ok(logins.some((session) => session === alive[0]), `rodada ${round}: a viva é de um dos logins paralelos`);
      assert.deepEqual(responses.filter((response) => response.statusCode !== 200).map(code), Array(parallel).fill('SESSION_REPLACED'), `rodada ${round}: perdedores`);
      assert.equal(await redis.exists(ctx.guard.loginLockKey(aluno.email)), 0, `rodada ${round}: lock liberado`);
    }
  });
}

test('A4: Redis fora do ar → fail-open (aluno passa) com métrica session_check_fail_open, sem esperar a cada pedido', { skip }, async (t) => {
  const down = new Redis('redis://127.0.0.1:1', { lazyConnect: true, maxRetriesPerRequest: 0, commandTimeout: 200, connectTimeout: 200, retryStrategy: () => null, enableOfflineQueue: false });
  down.on('error', () => undefined);
  t.after(() => down.disconnect());
  const clock = { now: Date.UTC(2026, 11, 15, 20, 0, 0) };
  const ctx = await buildApp(t, { redis: down, clock });
  const aluno = ctx.addAccount('student');
  const a = await ctx.login(aluno.email);
  const b = await ctx.login(aluno.email);
  const started = Date.now();
  assert.equal((await ctx.get('/api/v1/student/dashboard', a.access)).statusCode, 200);
  assert.equal((await ctx.get('/api/v1/student/dashboard', b.access)).statusCode, 200);
  assert.ok(Date.now() - started < 1_000, 'sem espera longa');
  assert.ok(ctx.logs.filter((log) => log.metric === 'session_check_fail_open').length >= 2);
});

function decodeSession(access: string) {
  const claims = decodeFakeJwt(access) as { sub: string; session_id: string; amr: Array<{ timestamp: number }>; app_metadata: { role: string } };
  return { userId: claims.sub, sessionId: claims.session_id, authTime: claims.amr[0]!.timestamp, role: claims.app_metadata.role };
}
