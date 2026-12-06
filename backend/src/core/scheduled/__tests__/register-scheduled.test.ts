import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerScheduledRoutes } from '../register-scheduled.js';

test('não registra sem CLOUD_TASKS_INVOKER_SA/INTERNAL_TASKS_BASE_URL', async () => {
  const app = Fastify();
  assert.equal(await registerScheduledRoutes(app, {}), false);
  await app.close();
});

test('registra e delega para a fábrica da rotina, criando o job uma vez', async () => {
  const app = Fastify();
  let built = 0; const inputs: unknown[] = [];
  const ok = await registerScheduledRoutes(app, { CLOUD_TASKS_INVOKER_SA: 'sa@x', INTERNAL_TASKS_BASE_URL: 'https://api.test' }, {
    pool: {} as never, verify: async (_t, aud) => ({ email: 'sa@x', email_verified: true, iss: 'https://accounts.google.com', aud }),
    factories: { 'email-outbox': async () => { built++; return async (input) => { inputs.push(input); return { processed: 1 } as never; }; } },
  });
  assert.equal(ok, true);
  for (let i = 0; i < 2; i++) {
    const res = await app.inject({ method: 'POST', url: '/internal/scheduled/email-outbox', headers: { authorization: 'Bearer t' } });
    assert.ok(res.statusCode < 300, res.body);
  }
  assert.equal(built, 1); assert.equal(inputs.length, 2);
  const missing = await app.inject({ method: 'POST', url: '/internal/scheduled/question-bank-recovery', headers: { authorization: 'Bearer t' } });
  assert.ok(missing.statusCode >= 500, missing.body);
  await app.close();
});

test('falha na subida se alguma rotina está em modo http sem as variáveis das rotas', async () => {
  const app = Fastify();
  await assert.rejects(registerScheduledRoutes(app, { SCHEDULED_EMAIL_OUTBOX_MODE: 'http' }), /email-outbox/);
  await app.close();
});
