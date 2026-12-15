import assert from 'node:assert/strict';
import test from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { createSessionRefresh, createSessionRefreshHook, type RefreshedSession, type SessionRefresher } from '../session-refresh.hook.js';

const jwt = (expSeconds: number) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.sig`;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const fresh = (n = 1): RefreshedSession => ({ accessToken: jwt(NOW / 1000 + 3600), refreshToken: `refresh-novo-${n}`, expiresIn: 3600 });

async function build(refresh: SessionRefresher, opts: { successTtlMs?: number; failureTtlMs?: number } = {}) {
  let clock = NOW;
  const app = Fastify(); await app.register(cookie);
  app.addHook('onRequest', createSessionRefreshHook({ refresh, now: () => clock, ...opts }));
  app.get('/api/v1/protected', async (request) => ({ accessCookie: request.cookies.mm_access_token ?? null, refreshCookie: request.cookies.mm_refresh_token ?? null, auth: request.headers.authorization ?? null }));
  app.post('/api/v1/auth/login', async (request) => ({ accessCookie: request.cookies.mm_access_token ?? null }));
  app.get('/other', async (request) => ({ accessCookie: request.cookies.mm_access_token ?? null }));
  return { app, advance: (ms: number) => { clock += ms; } };
}
const cookies = (access: string | null, refresh: string | null) => [access && `mm_access_token=${access}`, refresh && `mm_refresh_token=${refresh}`].filter(Boolean).join('; ');
const setCookies = (r: { headers: Record<string, unknown> }) => ([] as string[]).concat((r.headers['set-cookie'] as string[] | string | undefined) ?? []);

test('access token vencido + refresh válido: renova, devolve os dois cookies novos e a rota já vê o token novo', async () => {
  const calls: string[] = []; const { app } = await build(async (token) => { calls.push(token); return fresh(); });
  const r = await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(jwt(NOW / 1000 - 60), 'refresh-velho') } });
  assert.deepEqual(calls, ['refresh-velho']); const body = r.json();
  assert.equal(body.accessCookie, fresh().accessToken); assert.equal(body.refreshCookie, 'refresh-novo-1');
  const sc = setCookies(r); assert.ok(sc.some((c) => c.startsWith('mm_access_token=') && /HttpOnly/i.test(c) && /Max-Age=3600/.test(c))); assert.ok(sc.some((c) => c.startsWith('mm_refresh_token=refresh-novo-1') && /HttpOnly/i.test(c) && /Max-Age=2592000/.test(c)));
});

test('cookie de acesso ausente (expirou no navegador) também renova; a menos de 30 s de vencer renova antes', async () => {
  const { app } = await build(async () => fresh());
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(null, 'r1') } })).json().accessCookie, fresh().accessToken);
  const { app: app2 } = await build(async () => fresh(2));
  assert.equal((await app2.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(jwt(NOW / 1000 + 10), 'r2') } })).json().refreshCookie, 'refresh-novo-2');
});

test('5 requisições paralelas com o mesmo refresh token fazem UMA troca e todas recebem o mesmo token; chegada tardia (<30 s) reaproveita', async () => {
  let calls = 0; const { app, advance } = await build(async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 30)); return fresh(); });
  const headers = { cookie: cookies(null, 'mesmo-refresh') };
  const results = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'GET', url: '/api/v1/protected', headers })));
  assert.equal(calls, 1); assert.ok(results.every((r) => r.json().accessCookie === fresh().accessToken));
  advance(10_000); await app.inject({ method: 'GET', url: '/api/v1/protected', headers }); assert.equal(calls, 1);
  advance(40_000); await app.inject({ method: 'GET', url: '/api/v1/protected', headers }); assert.equal(calls, 2); // passou da janela de reaproveitamento
});

test('não renova: token válido, Authorization presente, sem refresh cookie, login/logout/signup e rotas fora da API', async () => {
  let calls = 0; const { app } = await build(async () => { calls += 1; return fresh(); });
  const valid = jwt(NOW / 1000 + 3000);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(valid, 'r') } })).json().accessCookie, valid);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(null, 'r'), authorization: 'Bearer abc' } })).json().auth, 'Bearer abc');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(jwt(NOW / 1000 - 5), null) } })).statusCode, 200);
  await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { cookie: cookies(null, 'r') } });
  await app.inject({ method: 'GET', url: '/other', headers: { cookie: cookies(null, 'r') } });
  assert.equal(calls, 0);
});

test('fail-open: refresh inválido/erro do Supabase não bloqueia nem altera cookies (a rota decide o 401) e a falha é lembrada por 60 s', async () => {
  let calls = 0; const { app, advance } = await build(async () => { calls += 1; throw new Error('supabase fora'); });
  const headers = { cookie: cookies(null, 'refresh-ruim') };
  const r = await app.inject({ method: 'GET', url: '/api/v1/protected', headers });
  assert.equal(r.statusCode, 200); assert.equal(r.json().accessCookie, null); assert.equal(setCookies(r).length, 0);
  await app.inject({ method: 'GET', url: '/api/v1/protected', headers }); assert.equal(calls, 1);
  advance(61_000); await app.inject({ method: 'GET', url: '/api/v1/protected', headers }); assert.equal(calls, 2);
  const none = await build(async () => null); assert.equal((await none.app.inject({ method: 'GET', url: '/api/v1/protected', headers })).json().accessCookie, null);
});

test('POST /auth/refresh: 200 com o token novo e cookies; sem refresh cookie ou refresh inválido = 401; compartilha a troca com o hook (1 chamada)', async () => {
  let calls = 0; const refresh: SessionRefresher = async (token) => { calls += 1; return token === 'bom' ? fresh() : null; };
  const instance = createSessionRefresh({ refresh, now: () => NOW });
  const app = Fastify(); await app.register(cookie); app.addHook('onRequest', instance.hook); app.post('/api/v1/auth/refresh', instance.refreshRoute); app.get('/api/v1/protected', async (request) => ({ a: request.cookies.mm_access_token ?? null }));
  const ok = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { cookie: cookies(null, 'bom') } });
  assert.equal(ok.statusCode, 200); assert.deepEqual(ok.json(), { data: { accessToken: fresh().accessToken, expiresIn: 3600 } }); assert.equal(setCookies(ok).length, 2);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/refresh' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { cookie: cookies(null, 'ruim') } })).statusCode, 401);
  await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(null, 'bom') } }); assert.equal(calls, 2); // 'bom' reaproveitado + 'ruim'
});
