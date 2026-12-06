import assert from 'node:assert/strict';
import test from 'node:test';
import { getFakeOidcPublicKey, signFakeOidcToken, verifyFakeOidcToken, FAKE_OIDC_KID } from './fake-oidc.js';
import { makeTaskPayload } from './payload-factory.js';

test('fake OIDC token signs and verifies Google-shaped RS256 claims', async () => {
  const now = 1_800_000_000;
  const token = signFakeOidcToken({
    email: 'invoker@test.invalid',
    aud: 'https://api.test.invalid/internal/tasks/document',
    nowSeconds: now,
  });
  const claims = await verifyFakeOidcToken(token, 'https://api.test.invalid/internal/tasks/document', now);
  assert.equal(claims.iss, 'https://accounts.google.com');
  assert.equal(claims.email, 'invoker@test.invalid');
  assert.equal(claims.email_verified, true);
  assert.equal(claims.exp, now + 300);
  assert.equal(await getFakeOidcPublicKey(FAKE_OIDC_KID), (await getFakeOidcPublicKey(FAKE_OIDC_KID)));
  await assert.rejects(verifyFakeOidcToken(token, 'wrong-audience', now), /audience/);
  await assert.rejects(verifyFakeOidcToken(token, 'https://api.test.invalid/internal/tasks/document', now + 301), /expired/);
});

test('payload factory covers each queue contract', () => {
  assert.deepEqual(makeTaskPayload('payments-webhooks'), { eventId: 'evt_test_001' });
  assert.deepEqual(makeTaskPayload('monitor-documents'), { documentId: 'doc_test_001' });
  assert.deepEqual(makeTaskPayload('monitor-question-bank-materialization'), { runId: 'materialization_test_001' });
  assert.deepEqual(makeTaskPayload('monitor-weekly-simulations'), { simulationId: 'simulation_test_001' });
});
