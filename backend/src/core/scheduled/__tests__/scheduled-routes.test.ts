import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { signFakeOidcToken, verifyFakeOidcToken } from '../../tasks/__tests__/helpers/fake-oidc.js';
import { scheduledRoutes, SCHEDULED_NAMES } from '../scheduled-routes.js';

const base = 'https://api.test.invalid';
const sa = 'scheduler@example.test';
test('each scheduled route requires OIDC from the configured account and returns a summary', async () => {
  const app = Fastify();
  const run = async () => ({ processed: 1, skipped: 0, failed: 0 });
  await app.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run });
  for (const name of SCHEDULED_NAMES) {
    const url = `/internal/scheduled/${name}`;
    const token = (email: string) => `Bearer ${signFakeOidcToken({ email, aud: `${base}${url}` })}`;
    assert.equal((await app.inject({ method: 'POST', url })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url, headers: { authorization: token('other@example.test') } })).statusCode, 403);
    const response = await app.inject({ method: 'POST', url, headers: { authorization: token(sa) } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { processed: 1, skipped: 0, failed: 0 });
  }
  await app.close();
});

test('unexpected failure returns 500 for scheduler retry', async () => {
  const app = Fastify();
  await app.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run: async () => { throw new Error('database unavailable'); } });
  const url = '/internal/scheduled/email-outbox';
  const authorization = `Bearer ${signFakeOidcToken({ email: sa, aud: `${base}${url}` })}`;
  const response = await app.inject({ method: 'POST', url, headers: { authorization } });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { status: 'retry' });
  await app.close();
});
