import assert from 'node:assert/strict';
import test from 'node:test';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { createSessionRefresh, hashRefreshToken, invalidateRefreshSessionCache, type RefreshedSession, type SessionRefresher } from '../session-refresh.hook.js';

const jwt = (expSeconds: number) => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.sig`;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const ORIGIN = 'https://www.meumonitoria.com.br';
const allowed = (origin: string) => origin === ORIGIN;
const fresh = (n = 1): RefreshedSession => ({ accessToken: jwt(NOW / 1000 + 3600), refreshToken: `refresh-novo-${n}`, expiresIn: 3600 });
const quiet = () => undefined;

type Opts = Partial<Parameters<typeof createSessionRefresh>[0]>;
async function build(refresh: SessionRefresher, opts: Opts = {}) {
  let clock = NOW; const logs: Array<{ message: string; details: Record<string, unknown> }> = [];
  const app = Fastify(); await app.register(cookie);
  const instance = createSessionRefresh({ refresh, now: () => clock, isOriginAllowed: allowed, log: (message, details) => { logs.push({ message, details }); }, ...opts });
  app.addHook('onRequest', instance.hook);
  app.post('/api/v1/auth/refresh', instance.refreshRoute);
  app.get('/api/v1/protected', async (request) => ({ accessCookie: request.cookies.mm_access_token ?? null, refreshCookie: request.cookies.mm_refresh_token ?? null, auth: request.headers.authorization ?? null }));
  app.post('/api/v1/auth/login', async (request) => ({ accessCookie: request.cookies.mm_access_token ?? null }));
  app.get('/other', async (request) => ({ accessCookie: request.cookies.mm_access_token ?? null }));
  return { app, instance, logs, advance: (ms: number) => { clock += ms; } };
}
const cookies = (access: string | null, refresh: string | null) => [access && `mm_access_token=${access}`, refresh && `mm_refresh_token=${refresh}`].filter(Boolean).join('; ');
const setCookies = (r: { headers: Record<string, unknown> }) => ([] as string[]).concat((r.headers['set-cookie'] as string[] | string | undefined) ?? []);
const web = { origin: ORIGIN };
const get = (app: Awaited<ReturnType<typeof build>>['app'], cookieHeader: string, extra: Record<string, string> = web, ip?: string) => app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookieHeader, ...extra }, ...(ip ? { remoteAddress: ip } : {}) });

test('access token vencido + refresh válido: renova, devolve os dois cookies novos e a rota já vê o token novo', async () => {
  const calls: string[] = []; const { app } = await build(async (token) => { calls.push(token); return fresh(); });
  const r = await get(app, cookies(jwt(NOW / 1000 - 60), 'refresh-velho'));
  assert.deepEqual(calls, ['refresh-velho']); const body = r.json();
  assert.equal(body.accessCookie, fresh().accessToken); assert.equal(body.refreshCookie, 'refresh-novo-1');
  const sc = setCookies(r); assert.ok(sc.some((c) => c.startsWith('mm_access_token=') && /HttpOnly/i.test(c) && /Max-Age=3600/.test(c))); assert.ok(sc.some((c) => c.startsWith('mm_refresh_token=refresh-novo-1') && /HttpOnly/i.test(c) && /Max-Age=2592000/.test(c)));
});

test('cookie de acesso ausente também renova; a menos de 30 s de vencer renova antes', async () => {
  const { app } = await build(async () => fresh());
  assert.equal((await get(app, cookies(null, 'refresh-um'))).json().accessCookie, fresh().accessToken);
  const { app: app2 } = await build(async () => fresh(2));
  assert.equal((await get(app2, cookies(jwt(NOW / 1000 + 10), 'refresh-dois'))).json().refreshCookie, 'refresh-novo-2');
});

test('5 requisições paralelas com o mesmo refresh token fazem UMA troca; reaproveita só por 10 s (TTL do Supabase), depois troca de novo', async () => {
  let calls = 0; const { app, advance } = await build(async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 30)); return fresh(); });
  const header = cookies(null, 'mesmo-refresh');
  const results = await Promise.all(Array.from({ length: 5 }, () => get(app, header)));
  assert.equal(calls, 1); assert.ok(results.every((r) => r.json().accessCookie === fresh().accessToken));
  advance(9_000); await get(app, header); assert.equal(calls, 1);
  advance(2_000); await get(app, header); assert.equal(calls, 2); // 11 s > 10 s: não reaproveita
});

test('TTL de sucesso nunca passa de 10 s, mesmo se configurado maior', async () => {
  let calls = 0; const { app, advance } = await build(async () => { calls += 1; return fresh(); }, { successTtlMs: 30_000 });
  const header = cookies(null, 'refresh-ttl-1'); await get(app, header); advance(11_000); await get(app, header); assert.equal(calls, 2);
});

test('não renova: token válido, Authorization, sem refresh cookie, login/logout/signup, rotas fora da API e refresh com formato inválido', async () => {
  let calls = 0; const { app } = await build(async () => { calls += 1; return fresh(); });
  const valid = jwt(NOW / 1000 + 3000);
  assert.equal((await get(app, cookies(valid, 'refresh-valido'))).json().accessCookie, valid);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(null, 'refresh-valido'), authorization: 'Bearer abc', ...web } })).json().auth, 'Bearer abc');
  assert.equal((await get(app, cookies(jwt(NOW / 1000 - 5), null))).statusCode, 200);
  await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { cookie: cookies(null, 'refresh-valido'), ...web } });
  await app.inject({ method: 'GET', url: '/other', headers: { cookie: cookies(null, 'refresh-valido'), ...web } });
  for (const bad of ['curto', 'tem espaco aqui!', 'x'.repeat(600), '%3Cscript%3E']) await get(app, cookies(null, bad));
  assert.equal(calls, 0);
});

test('fail-open: erro do Supabase não bloqueia nem altera cookies (a rota decide o 401); indisponibilidade é lembrada por 5 s, token recusado por 60 s', async () => {
  let calls = 0; const { app, advance } = await build(async () => { calls += 1; throw new Error('supabase fora'); });
  const header = cookies(null, 'refresh-ruim');
  const r = await get(app, header);
  assert.equal(r.statusCode, 200); assert.equal(r.json().accessCookie, null); assert.equal(setCookies(r).length, 0);
  await get(app, header); assert.equal(calls, 1);
  advance(6_000); await get(app, header); assert.equal(calls, 2); // indisponível: reavalia em ~5 s
  const none = await build(async () => null); assert.equal((await get(none.app, header)).json().accessCookie, null);
});

test('bloqueia a renovação sem Origin permitida nem Sec-Fetch-Site same-origin/same-site; libera com qualquer um dos dois', async () => {
  let calls = 0; const { app } = await build(async () => { calls += 1; return fresh(); });
  for (const [n, extra] of [['a', {}], ['b', { origin: 'https://evil.example' }], ['c', { 'sec-fetch-site': 'cross-site' }], ['d', { 'sec-fetch-site': 'none' }], ['e', { origin: 'http://localhost:3000' }]] as const) {
    const r = await get(app, cookies(null, `refresh-bloq-${n}`), { ...extra } as Record<string, string>); assert.equal(r.json().accessCookie, null);
  }
  assert.equal(calls, 0);
  assert.equal((await get(app, cookies(null, 'refresh-ok-aaa'), { 'sec-fetch-site': 'same-origin' })).json().accessCookie, fresh().accessToken);
  assert.equal((await get(app, cookies(null, 'refresh-ok-bbb'), { 'sec-fetch-site': 'same-site' })).json().accessCookie, fresh().accessToken);
  assert.equal((await get(app, cookies(null, 'refresh-ok-ccc'), web)).json().accessCookie, fresh().accessToken);
  assert.equal(calls, 3);
});

test('POST /auth/refresh: 200 com token novo e cookies; sem refresh/inválido = 401; sem Origin permitida = 403; compartilha a troca com o hook', async () => {
  let calls = 0; const refresh: SessionRefresher = async (token) => { calls += 1; return token === 'refresh-bom' ? fresh() : null; };
  const { app } = await build(refresh);
  const post = (cookieHeader?: string, headers: Record<string, string> = web) => app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { ...(cookieHeader ? { cookie: cookieHeader } : {}), ...headers } });
  const ok = await post(cookies(null, 'refresh-bom'));
  assert.equal(ok.statusCode, 200); assert.deepEqual(ok.json(), { data: { accessToken: fresh().accessToken, expiresIn: 3600 } }); assert.equal(setCookies(ok).length, 2);
  assert.equal((await post()).statusCode, 401);
  assert.equal((await post(cookies(null, 'refresh-ruim'))).statusCode, 401);
  for (const headers of [{}, { origin: 'https://evil.example' }, { origin: 'http://localhost:3000' }, { 'sec-fetch-site': 'same-origin' }] as Array<Record<string, string>>) assert.equal((await post(cookies(null, 'refresh-bom'), headers)).statusCode, 403);
  await get(app, cookies(null, 'refresh-bom')); assert.equal(calls, 2); // 'refresh-bom' reaproveitado + 'refresh-ruim'
});

test('limite de trocas por IP: o IP acima do teto não chega ao Supabase; outro IP não é afetado', async () => {
  let calls = 0; const { app, logs } = await build(async () => { calls += 1; return null; }, { ipExchangeLimit: { max: 3, windowMs: 60_000 }, breaker: { failures: 1000, windowMs: 60_000, openMs: 1 } });
  for (let i = 0; i < 10; i += 1) await get(app, cookies(null, `refresh-aleatorio-${i}`), web, '203.0.113.7');
  assert.equal(calls, 3); assert.ok(logs.some((l) => l.details.event === 'auth.session_refresh_ip_limited'));
  await get(app, cookies(null, 'refresh-outro-ip-1'), web, '203.0.113.8'); assert.equal(calls, 4);
});

test('disjuntor global: muitas FALHAS DO SUPABASE (exceção/5xx/429) seguidas abrem o circuito (nenhuma chamada ao Supabase) e fecham depois do período', async () => {
  let calls = 0; const { app, advance, logs } = await build(async () => { calls += 1; throw Object.assign(new Error('x'), { code: 'SESSION_REFRESH_UNAVAILABLE' }); }, { ipExchangeLimit: { max: 1000, windowMs: 60_000 }, breaker: { failures: 5, windowMs: 60_000, openMs: 30_000 } });
  for (let i = 0; i < 12; i += 1) await get(app, cookies(null, `refresh-disj-${i}`), web, `198.51.100.${i}`);
  assert.equal(calls, 5); assert.ok(logs.some((l) => l.details.event === 'auth.session_refresh_breaker_open'));
  advance(31_000); await get(app, cookies(null, 'refresh-disj-depois'), web, '198.51.100.99'); assert.equal(calls, 6);
});

test('cache: chave é sha256 (token cru não fica no cache nem no log), LRU com teto fixo', async () => {
  const { app, instance, logs } = await build(async () => null, { cacheMax: 3, ipExchangeLimit: { max: 1000, windowMs: 60_000 }, breaker: { failures: 1000, windowMs: 60_000, openMs: 1 } });
  for (let i = 0; i < 10; i += 1) await get(app, cookies(null, `refresh-lru-${i}`));
  assert.equal(instance.cacheSize(), 3);
  const text = JSON.stringify(logs); assert.ok(!text.includes('refresh-lru-')); assert.ok(logs.every((l) => l.details.event === 'auth.session_refresh_failed' && l.details.code === 'REFRESH_REJECTED' && String(l.details.tokenHash).length === 12));
  assert.ok(text.includes(hashRefreshToken('refresh-lru-0').slice(0, 12)));
});

test('LRU: entrada usada recentemente sobrevive; a mais antiga sai', async () => {
  let calls = 0; const { app } = await build(async (t) => { calls += 1; return t.includes('x') ? null : null; }, { cacheMax: 2, ipExchangeLimit: { max: 1000, windowMs: 60_000 }, breaker: { failures: 1000, windowMs: 60_000, openMs: 1 } });
  await get(app, cookies(null, 'refresh-lru-a')); await get(app, cookies(null, 'refresh-lru-b'));
  await get(app, cookies(null, 'refresh-lru-a')); // toca a
  await get(app, cookies(null, 'refresh-lru-c')); // expulsa b
  assert.equal(calls, 3); await get(app, cookies(null, 'refresh-lru-a')); assert.equal(calls, 3); await get(app, cookies(null, 'refresh-lru-b')); assert.equal(calls, 4);
});

test('logout invalida o cache: o refresh token antigo (e o novo derivado) não reabre a sessão dentro dos 10 s', async () => {
  let calls = 0; const { app } = await build(async () => { calls += 1; return fresh(calls); });
  const header = cookies(null, 'refresh-antes');
  await get(app, header); assert.equal(calls, 1);
  invalidateRefreshSessionCache('refresh-novo-1'); // logout do cookie já rotacionado
  await get(app, header); assert.equal(calls, 2);
  invalidateRefreshSessionCache('refresh-antes');
  await get(app, header); assert.equal(calls, 3);
});

test('rate limit efetivo na rota /auth/refresh quando o plugin é registrado antes (padrão do server.ts)', async () => {
  const app = Fastify(); await app.register(cookie); await app.register(rateLimit, { max: 1000, timeWindow: '1 minute' });
  const instance = createSessionRefresh({ refresh: async () => null, isOriginAllowed: allowed, log: quiet });
  app.addHook('onRequest', instance.hook);
  app.post('/api/v1/auth/refresh', { config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, instance.refreshRoute);
  const codes: number[] = [];
  for (let i = 0; i < 5; i += 1) codes.push((await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { cookie: cookies(null, 'refresh-rl-aaa'), ...web } })).statusCode);
  assert.deepEqual(codes, [401, 401, 401, 429, 429]);
});

test('o hook protege o Supabase sozinho mesmo com o rate limit por rota rodando depois dele (flood de tokens aleatórios)', async () => {
  let calls = 0;
  const app = Fastify(); await app.register(cookie); await app.register(rateLimit, { max: 1000, timeWindow: '1 minute' });
  const instance = createSessionRefresh({ refresh: async () => { calls += 1; return null; }, isOriginAllowed: allowed, log: quiet, ipExchangeLimit: { max: 5, windowMs: 60_000 } });
  app.addHook('onRequest', instance.hook);
  app.get('/api/v1/protected', async () => ({ ok: true }));
  for (let i = 0; i < 50; i += 1) await app.inject({ method: 'GET', url: '/api/v1/protected', headers: { cookie: cookies(null, `refresh-flood-${i}`), ...web } });
  assert.equal(calls, 5);
});

test('disjuntor ignora token RECUSADO: flood de tokens inválidos (IPs diferentes) não abre o circuito nem derruba a renovação de quem tem sessão válida', async () => {
  let calls = 0; const { app, logs } = await build(async (token) => { calls += 1; return token === 'refresh-valido-1' ? fresh() : null; }, { ipExchangeLimit: { max: 1000, windowMs: 60_000 }, breaker: { failures: 5, windowMs: 60_000, openMs: 30_000 } });
  for (let i = 0; i < 40; i += 1) await get(app, cookies(null, `refresh-lixo-${i}`), web, `192.0.2.${i}`);
  assert.equal(calls, 40); assert.ok(!logs.some((l) => l.details.event === 'auth.session_refresh_breaker_open'));
  assert.equal((await get(app, cookies(null, 'refresh-valido-1'), web, '192.0.2.200')).json().accessCookie, fresh().accessToken);
});

test('logout durante troca em voo: a sessão derivada não volta ao cache e o token encerrado não é reaproveitado', async () => {
  let calls = 0; let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  const { app, instance } = await build(async () => { calls += 1; await gate; return fresh(calls); });
  const header = cookies(null, 'refresh-em-voo');
  const pending = get(app, header); await new Promise((resolve) => setTimeout(resolve, 20));
  invalidateRefreshSessionCache('refresh-em-voo'); release(); await pending;
  assert.equal(instance.cacheSize(), 0);
  await get(app, header); assert.equal(calls, 2);
});

test('trustProxy por número de saltos: X-Forwarded-For forjado não vira o IP considerado (nem muda a chave do rate limit)', async () => {
  const ips: string[] = []; const app = Fastify({ trustProxy: 1 }); await app.register(rateLimit, { max: 3, timeWindow: '1 minute' });
  app.get('/ip', async (request) => { ips.push(request.ip); return { ok: true }; });
  const codes: number[] = [];
  for (let i = 0; i < 5; i += 1) codes.push((await app.inject({ method: 'GET', url: '/ip', remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': `6.6.6.${i}, 203.0.113.9` } })).statusCode);
  assert.ok(ips.every((ip) => ip === '203.0.113.9')); // o salto confiável (Cloud Run) anexa o IP real à direita
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  const outro = await app.inject({ method: 'GET', url: '/ip', remoteAddress: '10.0.0.1', headers: { 'x-forwarded-for': '1.1.1.1, 198.51.100.5' } }); assert.equal(outro.statusCode, 200);
});

test('servidor usa trustProxy numérico configurável (TRUST_PROXY_HOPS, padrão 1), nunca true', async () => {
  const { readFileSync } = await import('node:fs');
  const server = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8'); const env = readFileSync(new URL('../../config/env.ts', import.meta.url), 'utf8');
  assert.match(server, /trustProxy: env\.TRUST_PROXY_HOPS/); assert.doesNotMatch(server, /trustProxy: true/); assert.match(env, /TRUST_PROXY_HOPS: z\.coerce\.number\(\)\.int\(\)\.min\(0\)\.max\(5\)\.default\(1\)/);
});

test('Supabase 429/5xx/rede = indisponível (lança, TTL curto); token recusado 4xx = null', async () => {
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../../lib/supabase.ts', import.meta.url), 'utf8'), /!error\.status \|\| error\.status === 429 \|\| error\.status >= 500/);
});
