import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { supabaseAuth } from '../../lib/supabase.js';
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
