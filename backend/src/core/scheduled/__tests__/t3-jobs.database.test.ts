import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ensureLeaseTable } from './ensure-lease-table.js';
import { ScheduledLeaseStore } from '../scheduled-lease.js';
import { createQuestionBankRecoveryJob } from '../jobs/question-bank-recovery.job.js';
import { createDailyChallengeJob } from '../jobs/daily-challenge.job.js';

const url = process.env.SCHEDULED_TEST_DATABASE_URL;
const input = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 20000, batchSize: 10 });
const setEnv = () => Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url, SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: 'test', SUPABASE_SERVICE_ROLE_KEY: 'test', REDIS_URL: 'redis://127.0.0.1:6379', OPENROUTER_EMBEDDING_MODEL: 'test', OPENROUTER_QUESTION_MODEL: 'test', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') });


test.before(() => ensureLeaseTable(process.env.SCHEDULED_TEST_DATABASE_URL));
test('question bank recovery: stable key across runs, per-item failures, overlap skip', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool);
  const { enqueueQuestionBank } = await import('../../tasks/producer.js');
  const keys: string[] = [];
  const queue = { enqueue: async (_q: string, _p: unknown, o: { idempotencyKey: string }) => { keys.push(o.idempotencyKey); } } as never;
  const job = createQuestionBankRecoveryJob({ store, listRecoverable: async () => [{ id: 'run-a', attempts: 0 }, { id: 'run-b', attempts: 4 }], enqueue: (id, generation) => enqueueQuestionBank(queue, id, generation) });
  assert.deepEqual(await job(input()), { processed: 2, skipped: 0, failed: 0 }); await job(input());
  assert.equal(keys.length, 4); assert.equal(new Set(keys).size, 2);
  const flaky = createQuestionBankRecoveryJob({ store, listRecoverable: async () => [{ id: 'bad', attempts: 0 }, { id: 'good', attempts: 0 }], enqueue: async (id) => { if (id === 'bad') throw new Error('queue rejected'); } });
  assert.deepEqual(await flaky(input()), { processed: 1, skipped: 0, failed: 1 });
  let ready!: () => void; let unblock!: () => void; const entered = new Promise<void>((r) => { ready = r; }); const pause = new Promise<void>((r) => { unblock = r; });
  const slow = createQuestionBankRecoveryJob({ store, listRecoverable: async () => [{ id: 'x', attempts: 0 }], enqueue: async () => { ready(); await pause; } });
  const first = slow(input()); await entered; assert.deepEqual(await slow(input()), { processed: 0, skipped: 1, failed: 0 }); unblock(); await first;
  const failing = createQuestionBankRecoveryJob({ store, listRecoverable: async () => { throw new Error('database unavailable'); }, enqueue: async () => {} });
  await assert.rejects(failing(input()), /database/); await pool.end();
});

test('daily challenge: one per day for sequential and concurrent calls, rollover in Sao Paulo', { skip: !url }, async () => {
  setEnv();
  const { randomUUID } = await import('node:crypto'); const { prisma } = await import('../../../lib/prisma.js');
  const { DailyChallengeGenerationService } = await import('../../../modules/daily_challgens/services/daily-challenge-generation.service.js');
  const id = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date() } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `S${id}`, position: 1 } });
  for (let i = 0; i < 4; i++) await prisma.question.create({ data: { teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, text: `q${i}`, alternatives: [], textHash: `${id}${i}`, sourceKey: `${id}-${i}`, status: 'APPROVED' } as never });
  const base = new DailyChallengeGenerationService();
  const service = { generateForDate: async (now: Date, options: never) => { const r = await base.generateForDate(now, options); return r; } };
  let clock = new Date('2026-12-06T01:00:00.000Z'); // 22:00 BRT on 12/05
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool);
  const job = createDailyChallengeJob({ store, now: () => clock, generate: (now, options) => service.generateForDate(now, options as never) as never });
  const count = () => prisma.dailyChallenge.count({ where: { monitorId: monitor.id } });
  await job(input()); await job(input()); assert.equal(await count(), 1);
  // concurrent: one runs, other is skipped by the lease; plus unique constraint covers a raw race
  await Promise.all([job(input()), job(input())]); assert.equal(await count(), 1);
  await Promise.all([base.generateForDate(clock), base.generateForDate(clock)]); assert.equal(await count(), 1);
  clock = new Date('2026-12-06T02:59:00.000Z'); await job(input()); assert.equal(await count(), 1); // 23:59 BRT still 12/05
  clock = new Date('2026-12-06T03:01:00.000Z'); await job(input()); // 00:01 BRT 12/06
  const rows = await prisma.dailyChallenge.findMany({ where: { monitorId: monitor.id }, orderBy: { challengeDate: 'asc' } });
  assert.deepEqual(rows.map((r) => r.challengeDate.toISOString().slice(0, 10)), ['2026-12-05', '2026-12-06']);
  await job(input()); assert.equal(await count(), 2);
  await pool.end(); await prisma.$disconnect();
});

test('daily challenge and question bank routes enforce OIDC and return summaries', { skip: !url }, async () => {
  const { default: Fastify } = await import('fastify'); const { scheduledRoutes } = await import('../scheduled-routes.js');
  const { signFakeOidcToken, verifyFakeOidcToken } = await import('../../tasks/__tests__/helpers/fake-oidc.js');
  const pool = new pg.Pool({ connectionString: url }); const store = new ScheduledLeaseStore(pool); const base = 'https://example.invalid'; const sa = 'scheduler@example.invalid';
  const daily = createDailyChallengeJob({ store, generate: async () => ({ created: 1, existing: 2, unavailable: 0, failed: 0, skipped: 0 }) });
  const qb = createQuestionBankRecoveryJob({ store, listRecoverable: async () => [], enqueue: async () => {} });
  const app = Fastify(); await app.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run: (name) => name === 'daily-challenge' ? daily(input()) : qb(input()) });
  for (const [name, expected] of [['daily-challenge', { processed: 1, skipped: 2, failed: 0 }], ['question-bank-recovery', { processed: 0, skipped: 0, failed: 0 }]] as const) {
    const path = `/internal/scheduled/${name}`; const token = (email: string) => `Bearer ${signFakeOidcToken({ email, aud: `${base}${path}` })}`;
    assert.equal((await app.inject({ method: 'POST', url: path })).statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: path, headers: { authorization: token('other@example.invalid') } })).statusCode, 403);
    const response = await app.inject({ method: 'POST', url: path, headers: { authorization: token(sa) } }); assert.equal(response.statusCode, 200); assert.deepEqual(response.json(), expected);
  }
  const failing = createDailyChallengeJob({ store, generate: async () => { throw new Error('database down'); } });
  const bad = Fastify(); await bad.register(scheduledRoutes, { baseUrl: base, invokerServiceAccount: sa, verify: verifyFakeOidcToken, run: () => failing(input()) });
  const path = '/internal/scheduled/daily-challenge';
  assert.equal((await bad.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${signFakeOidcToken({ email: sa, aud: `${base}${path}` })}` } })).statusCode, 500);
  await app.close(); await bad.close(); await pool.end();
});
