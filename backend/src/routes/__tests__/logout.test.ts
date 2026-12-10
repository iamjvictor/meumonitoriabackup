import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { refreshTokenExchanger, supabaseAuth } from '../../lib/supabase.js';
import { authMiddleware } from '../../middleware/auth.middleware.js';
import { createErrorHandler } from '../../core/errors/error-handler.js';
import { authRoutes } from '../auth.routes.js';

test('logout encerra a sessão atual e a próxima visita sem credenciais exige login', async (t) => {
  const app = Fastify({ trustProxy: true });
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(rateLimit);
  app.setErrorHandler(createErrorHandler());
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  app.get('/api/v1/session', { onRequest: authMiddleware }, async () => ({ authenticated: true }));
  t.mock.method(supabaseAuth.auth, 'getUser', async () => ({ data: { user: { id: 'test-user' } }, error: null }));
  const signOut = t.mock.method(supabaseAuth.auth.admin, 'signOut', async () => ({ data: null, error: null }));
  const jar = new Map([['mm_access_token', 'test-access'], ['mm_refresh_token', 'test-refresh']]);
  const requestHeaders = () => ({
    'x-forwarded-proto': 'https',
    cookie: [...jar].map(([name, value]) => name + '=' + value).join('; '),
  });

  const before = await app.inject({ url: '/api/v1/session', headers: requestHeaders() });
  assert.equal(before.statusCode, 200);
  const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: requestHeaders() });
  assert.equal(logout.statusCode, 204);
  assert.deepEqual(signOut.mock.calls.map(call => call.arguments), [['test-access', 'local']]);
  assert.equal(logout.cookies.length, 2);
  for (const expired of logout.cookies) {
    assert.equal(expired.maxAge, 0);
    assert.equal(expired.path, '/');
    assert.equal(expired.sameSite, 'None');
    assert.equal(expired.secure, true);
    assert.equal(expired.httpOnly, true);
    jar.delete(expired.name);
  }

  const after = await app.inject({ url: '/api/v1/session', headers: requestHeaders() });
  assert.equal(after.statusCode, 401);
});

test('mantém os cookies para tentar de novo quando o provedor está indisponível', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(rateLimit);
  app.setErrorHandler(createErrorHandler());
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  t.mock.method(supabaseAuth.auth.admin, 'signOut', async () => ({
    data: null,
    error: { status: 503 },
  }));

  const result = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    headers: { cookie: 'mm_access_token=test-access; mm_refresh_token=test-refresh' },
  });

  assert.equal(result.statusCode, 503);
  assert.equal(result.json().error.code, 'LOGOUT_UNAVAILABLE');
  assert.equal(result.headers['set-cookie'], undefined);
});

async function buildLogoutApp(t: { after(fn: () => unknown): void }) {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(rateLimit);
  app.setErrorHandler(createErrorHandler());
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  return app;
}
const logoutWith = (app: Awaited<ReturnType<typeof buildLogoutApp>>, cookieHeader?: string) =>
  app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: cookieHeader ? { cookie: cookieHeader } : {} });

test('so refresh: troca o refresh por sessao e revoga com scope local', async (t) => {
  const app = await buildLogoutApp(t);
  const exchange = t.mock.method(refreshTokenExchanger, 'exchange', async () => ({ accessToken: 'fresh-access' }));
  const signOut = t.mock.method(supabaseAuth.auth.admin, 'signOut', async () => ({ data: null, error: null }));

  const result = await logoutWith(app, 'mm_refresh_token=old-refresh');

  assert.equal(result.statusCode, 204);
  assert.deepEqual(exchange.mock.calls.map(c => c.arguments), [['old-refresh']]);
  assert.deepEqual(signOut.mock.calls.map(c => c.arguments), [['fresh-access', 'local']]);
  assert.equal(result.cookies.length, 2);
});

test('so access: revoga por ele e nao troca refresh', async (t) => {
  const app = await buildLogoutApp(t);
  const exchange = t.mock.method(refreshTokenExchanger, 'exchange', async () => ({ accessToken: 'x' }));
  const signOut = t.mock.method(supabaseAuth.auth.admin, 'signOut', async () => ({ data: null, error: null }));

  const result = await logoutWith(app, 'mm_access_token=only-access');

  assert.equal(result.statusCode, 204);
  assert.equal(exchange.mock.callCount(), 0);
  assert.deepEqual(signOut.mock.calls.map(c => c.arguments), [['only-access', 'local']]);
});

test('access expirado + refresh: cai no refresh e revoga a sessao', async (t) => {
  const app = await buildLogoutApp(t);
  t.mock.method(refreshTokenExchanger, 'exchange', async () => ({ accessToken: 'fresh-access' }));
  const signOut = t.mock.method(supabaseAuth.auth.admin, 'signOut', async (token: string) => (
    token === 'expired-access' ? { data: null, error: { status: 401 } } : { data: null, error: null }
  ));

  const result = await logoutWith(app, 'mm_access_token=expired-access; mm_refresh_token=old-refresh');

  assert.equal(result.statusCode, 204);
  assert.deepEqual(signOut.mock.calls.map(c => c.arguments), [['expired-access', 'local'], ['fresh-access', 'local']]);
});

test('sem cookies: 204 idempotente sem chamar o provedor', async (t) => {
  const app = await buildLogoutApp(t);
  const exchange = t.mock.method(refreshTokenExchanger, 'exchange', async () => ({ accessToken: 'x' }));
  const signOut = t.mock.method(supabaseAuth.auth.admin, 'signOut', async () => ({ data: null, error: null }));

  const result = await logoutWith(app);

  assert.equal(result.statusCode, 204);
  assert.equal(exchange.mock.callCount(), 0);
  assert.equal(signOut.mock.callCount(), 0);
});

test('refresh ja invalido: 204 idempotente; provedor fora do ar: 503 sem limpar cookies', async (t) => {
  const app = await buildLogoutApp(t);
  const exchange = t.mock.method(refreshTokenExchanger, 'exchange', async () => ({ accessToken: null, status: 400 }));
  t.mock.method(supabaseAuth.auth.admin, 'signOut', async () => ({ data: null, error: null }));
  assert.equal((await logoutWith(app, 'mm_refresh_token=dead')).statusCode, 204);

  exchange.mock.mockImplementation(async () => ({ accessToken: null, status: 503 }));
  const down = await logoutWith(app, 'mm_refresh_token=r');
  assert.equal(down.statusCode, 503);
  assert.equal(down.headers['set-cookie'], undefined);
});
