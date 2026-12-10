import '../../tasks/__tests__/test-env.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { createErrorHandler } from '../error-handler.js';

// Rota REAL /api/v1/auth/login. Senha vazia falha na validacao (400) sem tocar Supabase/rede,
// mas o rate limit ja contou a tentativa: 400 = passou pelo limite, 429 = bloqueado.
async function buildApp() {
  const { authRoutes } = await import('../../../routes/auth.routes.js');
  const app = Fastify({ trustProxy: true });
  await app.register(rateLimit, { max: 100, timeWindow: '1 minute' });
  app.setErrorHandler(createErrorHandler(() => {}));
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  return app;
}

const login = (app: Awaited<ReturnType<typeof buildApp>>, email: string, ip = '203.0.113.20') =>
  app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: ip, payload: { email, password: '' } });

test('rota real: 11a tentativa da mesma conta = 429 RATE_LIMITED; 40 contas distintas passam', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let i = 0; i < 10; i += 1) assert.equal((await login(app, 'aluno@example.test')).statusCode, 400);
  const blocked = await login(app, 'aluno@example.test');
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().error.code, 'RATE_LIMITED');
  for (let n = 0; n < 40; n += 1) assert.equal((await login(app, `escola${n}@example.test`)).statusCode, 400);
});

test('rota real: teto por IP - a 201a conta distinta do mesmo IP = 429; outro IP segue livre', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let n = 1; n <= 200; n += 1) {
    assert.equal((await login(app, `conta${n}@example.test`, '203.0.113.30')).statusCode, 400, `conta ${n}`);
  }
  const blocked = await login(app, 'conta201@example.test', '203.0.113.30');
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().error.code, 'RATE_LIMITED');
  assert.equal((await login(app, 'conta1@example.test', '203.0.113.31')).statusCode, 400);
});
