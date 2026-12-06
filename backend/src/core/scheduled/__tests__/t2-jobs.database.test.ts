import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureLeaseTable } from './ensure-lease-table.js';
import { ScheduledLeaseStore } from '../scheduled-lease.js';
import { createPaymentWebhooksRecoveryJob } from '../jobs/payment-webhooks-recovery.job.js';
import { createPaymentAccountSyncJob } from '../jobs/payment-account-webhooks-sync.job.js';

const url = process.env.SCHEDULED_TEST_DATABASE_URL;
const input = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 20000, batchSize: 10 });

test.before(() => ensureLeaseTable(process.env.SCHEDULED_TEST_DATABASE_URL));
test('payment recovery deduplicates and account synchronization does not overlap', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool); const keys = new Set<string>();
  const recovery = createPaymentWebhooksRecoveryJob({ store, markExhausted: async () => 0, listRecoverable: async () => [{ id: 'event' }], enqueue: async (id) => { keys.add(`${id}:recovery:${Math.floor(Date.now() / 60000)}`); } });
  await recovery(input()); await recovery(input()); assert.equal(keys.size, 1);
  let ready!: () => void; let unblock!: () => void; const entered = new Promise<void>((r) => { ready = r; }); const pause = new Promise<void>((r) => { unblock = r; }); let calls = 0;
  const sync = createPaymentAccountSyncJob({ store, markStale: async () => 0, listPending: async () => [{ id: 'account' }], sync: async () => { calls++; ready(); await pause; } });
  const first = sync(input()); await entered; assert.deepEqual(await sync(input()), { processed: 0, skipped: 1, failed: 0 }); unblock(); await first; assert.equal(calls, 1); await pool.end();
});

test('payment routes enforce OIDC and return summaries', { skip: !url }, async () => {
  const { default: Fastify } = await import('fastify'); const { scheduledRoutes } = await import('../scheduled-routes.js');
  const { signFakeOidcToken, verifyFakeOidcToken } = await import('../../tasks/__tests__/helpers/fake-oidc.js');
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool); const base = 'https://example.invalid'; const sa = 'scheduler@example.invalid';
  const recovery = createPaymentWebhooksRecoveryJob({ store, markExhausted: async () => 0, listRecoverable: async () => [], enqueue: async () => {} });
  const sync = createPaymentAccountSyncJob({ store, markStale: async () => 0, listPending: async () => [], sync: async () => {} });
  const app = Fastify(); await app.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run: (name) => name === 'payment-webhooks-recovery' ? recovery(input()) : sync(input()) });
  for (const name of ['payment-webhooks-recovery', 'payment-account-webhooks-sync']) {
    const path = `/internal/scheduled/${name}`; const token = (email: string) => `Bearer ${signFakeOidcToken({ email, aud: `${base}${path}` })}`;
    assert.equal((await app.inject({ method: 'POST', url: path })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: path, headers: { authorization: token('other@example.invalid') } })).statusCode, 403);
    const response = await app.inject({ method: 'POST', url: path, headers: { authorization: token(sa) } }); assert.equal(response.statusCode, 200); assert.deepEqual(response.json(), { processed: 0, skipped: 0, failed: 0 });
  }
  await app.close(); await pool.end();
});

test('real account claim and fake Asaas synchronize once across repeated runs', { skip: !url }, async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test', SUPABASE_SERVICE_ROLE_KEY: 'test', REDIS_URL: 'redis://127.0.0.1:6379', OPENROUTER_EMBEDDING_MODEL: 'test', OPENROUTER_QUESTION_MODEL: 'test', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
  const { randomUUID } = await import('node:crypto'); const { prisma } = await import('../../../lib/prisma.js');
  const { PaymentAccountRepository } = await import('../../../modules/payments/infrastructure/persistence/payment-account.repository.js');
  const { SyncPaymentAccountWebhookUseCase } = await import('../../../modules/payments/application/commands/sync-payment-account-webhook.use-case.js');
  const id = randomUUID(); const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Test', email: `${id}@example.test`, username: id, area: 'test', pageSlug: id, termsAcceptedAt: new Date() } });
  const account = await prisma.paymentAccount.create({ data: { teacherId: teacher.id, environment: 'SANDBOX', webhookSyncState: 'PENDING', webhookSyncNextAttemptAt: new Date(0) } });
  await prisma.paymentAccountCredential.create({ data: { paymentAccountId: account.id, environment: 'SANDBOX', ciphertext: 'fake', nonce: 'fake', authTag: 'fake' } });
  const credentials = { encrypt: () => ({ ciphertext: 'fake', nonce: 'fake', authTag: 'fake', keyVersion: 1 }), decrypt: () => 'fake' };
  const repository = new PaymentAccountRepository(credentials, prisma); let calls = 0;
  const useCase = new SyncPaymentAccountWebhookUseCase(repository, credentials, { ensureAccountStatusWebhook: async () => { calls++; return { webhookId: `fake-${id}` }; } });
  const pool = new pg.Pool({ connectionString: url });
  const job = createPaymentAccountSyncJob({ store: new ScheduledLeaseStore(pool), markStale: async () => 0, listPending: async () => (await repository.findPendingWebhookSync('SANDBOX', 10_000)).filter((row) => row.id === account.id), sync: (accountId) => useCase.execute(accountId, 'SANDBOX') });
  assert.equal((await job(input())).processed, 1); assert.equal((await job(input())).processed, 0); assert.equal(calls, 1);
  assert.equal((await prisma.paymentAccount.findUniqueOrThrow({ where: { id: account.id } })).webhookSyncState, 'ACTIVE');
  await pool.end(); await prisma.$disconnect();
});

test('real webhook repository and recovery key deduplicate within the same minute', { skip: !url }, async () => {
  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test', SUPABASE_SERVICE_ROLE_KEY: 'test', REDIS_URL: 'redis://127.0.0.1:6379', OPENROUTER_EMBEDDING_MODEL: 'test', OPENROUTER_QUESTION_MODEL: 'test', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });
  const { randomUUID } = await import('node:crypto'); const { prisma } = await import('../../../lib/prisma.js');
  const { PrismaPaymentWebhookRepository } = await import('../../../modules/payments/infrastructure/persistence/prisma-webhook.repository.js');
  const { paymentWebhookIdempotencyKey } = await import('../../../modules/payments/jobs/payment-webhook.queue.js');
  const event = await prisma.paymentWebhookEvent.create({ data: { environment: 'SANDBOX', providerEventId: randomUUID(), eventType: 'TEST', payload: {}, state: 'RECEIVED' } });
  const repository = new PrismaPaymentWebhookRepository('SANDBOX'); const pool = new pg.Pool({ connectionString: url }); const keys = new Set<string>(); const now = Date.now();
  const job = createPaymentWebhooksRecoveryJob({ store: new ScheduledLeaseStore(pool), markExhausted: (limit) => repository.markExhaustedForAttention(limit), listRecoverable: async () => (await repository.findRecoverable(10_000)).filter((row) => row.id === event.id), enqueue: async (id) => { keys.add(paymentWebhookIdempotencyKey(id, { recovery: true, now })); } });
  assert.equal((await job(input())).processed, 1); assert.equal((await job(input())).processed, 1); assert.equal(keys.size, 1);
  await pool.end(); await prisma.$disconnect();
});

test('webhook and account jobs skip overlaps and continue after item failure', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool);
  let ready!: () => void; let unblock!: () => void; const entered = new Promise<void>((r) => { ready = r; }); const pause = new Promise<void>((r) => { unblock = r; });
  const recovery = createPaymentWebhooksRecoveryJob({ store, markExhausted: async () => 0, listRecoverable: async () => [{ id: 'bad' }, { id: 'good' }], enqueue: async (id) => { if (id === 'bad') throw new Error('bad item'); ready(); await pause; } });
  const first = recovery(input()); await entered; assert.deepEqual(await recovery(input()), { processed: 0, skipped: 1, failed: 0 }); unblock(); assert.deepEqual(await first, { processed: 1, skipped: 0, failed: 1 });
  const sync = createPaymentAccountSyncJob({ store, markStale: async () => 0, listPending: async () => [{ id: 'bad' }, { id: 'good' }], sync: async (id) => { if (id === 'bad') throw new Error('provider failure'); } });
  assert.deepEqual(await sync(input()), { processed: 1, skipped: 0, failed: 1 }); await pool.end();
});
