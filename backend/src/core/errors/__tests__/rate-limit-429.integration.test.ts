import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { createErrorHandler } from '../error-handler.js';
import { loginRateLimit, loginRateLimitKey, signupRateLimit } from '../../../config/auth-rate-limits.js';

async function buildApp() {
  const app = Fastify({ trustProxy: true });
  await app.register(rateLimit, { max: 1000, timeWindow: '1 minute' });
  app.setErrorHandler(createErrorHandler(() => {}));
  app.post('/api/v1/auth/login', { config: { rateLimit: loginRateLimit } }, async (_req, reply) => reply.code(200).send({ ok: true }));
  app.post('/api/v1/auth/signup', { config: { rateLimit: signupRateLimit } }, async (_req, reply) => reply.code(201).send({ ok: true }));
  return app;
}

const login = (app: Awaited<ReturnType<typeof buildApp>>, email: unknown, ip = '203.0.113.10') =>
  app.inject({ method: 'POST', url: '/api/v1/auth/login', remoteAddress: ip, payload: { email, password: 'x' } });

test('login: a 11a tentativa da mesma conta e IP devolve 429 RATE_LIMITED (nao 500)', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let i = 0; i < 10; i += 1) assert.equal((await login(app, 'aluno@example.test')).statusCode, 200);

  const blocked = await login(app, 'aluno@example.test');
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().error.code, 'RATE_LIMITED');
  assert.equal(blocked.json().error.message, 'Muitas tentativas. Tente novamente em alguns minutos.');
  assert.ok(Number(blocked.headers['retry-after']) > 0);
});

test('login: e-mail com caixa/espacos diferentes conta como a mesma conta', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let i = 0; i < 10; i += 1) await login(app, i % 2 ? ' ALUNO@Example.test ' : 'aluno@example.test');
  assert.equal((await login(app, 'Aluno@example.test')).statusCode, 429);
});

test('login: alunos diferentes atras do mesmo IP (NAT) nao bloqueiam uns aos outros', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let i = 0; i < 11; i += 1) await login(app, 'a@example.test');
  assert.equal((await login(app, 'a@example.test')).statusCode, 429);
  for (let n = 0; n < 40; n += 1) {
    assert.equal((await login(app, `aluno${n}@example.test`)).statusCode, 200);
  }
});

test('login: corpo invalido usa chave so de IP, separada das contas', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let i = 0; i < 10; i += 1) await login(app, undefined);
  assert.equal((await login(app, undefined)).statusCode, 429);
  assert.equal((await login(app, 'aluno@example.test')).statusCode, 200);
});

test('chave de login nao contem o e-mail em claro', () => {
  const key = loginRateLimitKey({ ip: '203.0.113.10', body: { email: 'Segredo@Example.test' } });
  assert.ok(!key.toLowerCase().includes('segredo'));
});

test('signup: teto por IP comporta uma turma e ainda responde 429 acima dele', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: {} })).statusCode, 201);
  }
  const blocked = await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: {} });
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.json().error.code, 'RATE_LIMITED');
});
