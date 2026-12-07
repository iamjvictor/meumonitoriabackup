import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import Fastify from 'fastify';
import pg from 'pg';
import { ScheduledLeaseStore } from '../../../core/scheduled/scheduled-lease.js';
import { prisma } from '../../../lib/prisma.js';
import type { EnqueueOptions, QueueName, TaskPayloads, TaskQueue } from '../../../core/tasks/task-queue.js';
import { internalTaskRoutes } from '../../../core/tasks/internal-task-routes.js';
import { PrismaProcessedTaskStore } from '../../../core/tasks/processed-tasks.js';
import { signFakeOidcToken, verifyFakeOidcToken } from '../../../core/tasks/__tests__/helpers/fake-oidc.js';
import { createEmailOutboxJob } from '../../../core/scheduled/jobs/email-outbox.job.js';
import { EmailOutboxCipher } from '../outbox-crypto.js';
import { EmailOutboxRepository } from '../outbox.repository.js';
import { EmailOutboxProcessor, PrismaEmailOutboxStore } from '../outbox.processor.js';
import { ResendEmailError } from '../resend-email.provider.js';
import { createEmailOutboxTaskHandler } from '../email-outbox-task.js';
import { emailOutboxTaskKey, enqueueTransactionalEmail, transactionWithEmails } from '../transactional-email.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));
const cipher = new EmailOutboxCipher(Buffer.alloc(32, 21).toString('base64'));
const outbox = new EmailOutboxRepository(cipher, prisma, 'SANDBOX');
const store = new PrismaEmailOutboxStore('SANDBOX', prisma);
const FROM = 'MeuMonitor <noreply@example.test>';
const cloudEnv = { TASK_QUEUE_DRIVER_EMAIL_OUTBOX: 'cloudtasks' } as NodeJS.ProcessEnv;
const template = (data: { name: string }) => ({ subject: `Olá ${data.name}`, html: `<p>${data.name}</p>`, text: data.name });
after(async () => { if (canRun) await prisma.$disconnect(); });

type Enqueued = { queue: QueueName; payload: unknown; opts: EnqueueOptions };
function fakeQueue(fail = false) {
  const calls: Enqueued[] = [];
  const names = new Set<string>();
  const queue: TaskQueue = {
    async enqueue<Q extends QueueName>(name: Q, payload: TaskPayloads[Q], opts: EnqueueOptions) {
      if (fail) throw new Error('cloud tasks unavailable');
      if (names.has(opts.idempotencyKey)) return; // mesmo nome = dedupe nativo
      names.add(opts.idempotencyKey);
      calls.push({ queue: name, payload, opts });
    },
  };
  return { queue, calls };
}
function fakeProvider(behavior: () => Promise<{ id: string }>) {
  let sends = 0;
  return { provider: { send: async () => { sends++; return behavior(); } } as never, sends: () => sends };
}
const recipient = () => `aluno-${randomUUID()}@example.test`;
async function writeEmail(key: string, dispatch: { queue: TaskQueue; env: NodeJS.ProcessEnv }, rollback = false) {
  let outboxId = '';
  const promise = transactionWithEmails(prisma, async (tx) => {
    const result = await enqueueTransactionalEmail(tx, { purpose: 'TEST_EMAIL', recipient: recipient(), idempotencyKey: key, template, data: { name: 'Ana' } }, { outbox, from: FROM });
    outboxId = result!.outboxId;
    if (rollback) throw new Error('rollback do evento');
  }, { dispatch });
  if (rollback) await assert.rejects(promise, /rollback do evento/); else await promise;
  return outboxId;
}

beforeEach(async () => { if (canRun) await prisma.emailOutboxMessage.deleteMany({ where: { purpose: 'TEST_EMAIL' } }); });

test('commit → uma tarefa email-<id>-0 com { outboxId }', { skip: !canRun }, async () => {
  const { queue, calls } = fakeQueue();
  const id = await writeEmail(`test:${randomUUID()}`, { queue, env: cloudEnv });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { queue: 'email-outbox', payload: { outboxId: id }, opts: { idempotencyKey: emailOutboxTaskKey(id, 0), delaySeconds: undefined } });
  assert.equal((await prisma.emailOutboxMessage.findUniqueOrThrow({ where: { id } })).status, 'PENDING');
});

test('rollback → nenhuma linha e nenhuma tarefa', { skip: !canRun }, async () => {
  const { queue, calls } = fakeQueue();
  const key = `test:${randomUUID()}`;
  await writeEmail(key, { queue, env: cloudEnv }, true);
  assert.equal(calls.length, 0);
  assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: key } }), 0);
});

test('driver scheduler (padrão) → grava mas não cria tarefa', { skip: !canRun }, async () => {
  const { queue, calls } = fakeQueue();
  await writeEmail(`test:${randomUUID()}`, { queue, env: { TASK_QUEUE_DRIVER_EMAIL_OUTBOX: 'scheduler' } as NodeJS.ProcessEnv });
  await writeEmail(`test:${randomUUID()}`, { queue, env: {} as NodeJS.ProcessEnv });
  assert.equal(calls.length, 0);
});

test('mesmo evento duas vezes → um e-mail; tarefa duplicada → um envio só', { skip: !canRun }, async () => {
  const { queue, calls } = fakeQueue();
  const key = `test:${randomUUID()}`;
  const id = await writeEmail(key, { queue, env: cloudEnv });
  assert.equal(await writeEmail(key, { queue, env: cloudEnv }), id);
  assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: key } }), 1);
  assert.equal(calls.length, 1);

  const { provider, sends } = fakeProvider(async () => ({ id: 'resend-1' }));
  const handler = createEmailOutboxTaskHandler({ process: (outboxId) => new EmailOutboxProcessor(store, cipher, provider).process(outboxId), findSchedule: async () => null });
  const app = Fastify();
  await app.register(internalTaskRoutes, { handlers: { 'email-outbox': handler }, invokerServiceAccount: 'tasks@example.test', baseUrl: 'https://api.example.test', store: new PrismaProcessedTaskStore(prisma), verify: verifyFakeOidcToken as never });
  const deliver = (taskName: string) => app.inject({ method: 'POST', url: '/internal/tasks/email-outbox', payload: { outboxId: id }, headers: {
    authorization: `Bearer ${signFakeOidcToken({ email: 'tasks@example.test', aud: 'https://api.example.test/internal/tasks/email-outbox' })}`, 'x-cloudtasks-taskname': taskName,
  } });
  const taskName = `email-${id}-0-${randomUUID()}`;
  const first = await deliver(taskName);
  const sameName = await deliver(taskName);
  const otherName = await deliver(`${taskName}-x`);
  assert.deepEqual([first.statusCode, sameName.statusCode, otherName.statusCode], [200, 200, 200]);
  assert.equal(sameName.json().status, 'duplicate');
  assert.equal(sends(), 1);
  assert.equal((await prisma.emailOutboxMessage.findUniqueOrThrow({ where: { id } })).status, 'ACCEPTED');
  await app.close();
});

test('RETRY → nova tarefa email-<id>-1 agendada para nextAttemptAt; responde 200', { skip: !canRun }, async () => {
  const { queue, calls } = fakeQueue();
  const id = await writeEmail(`test:${randomUUID()}`, { queue, env: cloudEnv });
  const { provider } = fakeProvider(async () => { throw new ResendEmailError('upstream', 503); });
  const handler = createEmailOutboxTaskHandler({
    process: (outboxId) => new EmailOutboxProcessor(store, cipher, provider).process(outboxId),
    findSchedule: (outboxId) => prisma.emailOutboxMessage.findFirst({ where: { id: outboxId }, select: { status: true, attempts: true, nextAttemptAt: true } }),
    dispatch: { queue, env: cloudEnv },
  });
  assert.deepEqual(await handler({ outboxId: id }), { outcome: 'RETRY' });
  const row = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: { id } });
  assert.equal(row.status, 'RETRY');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.opts.idempotencyKey, emailOutboxTaskKey(id, 1));
  assert.ok(calls[1]!.opts.delaySeconds! >= 55 && calls[1]!.opts.delaySeconds! <= 61, `delay ${calls[1]!.opts.delaySeconds}`);
  // Entrega antecipada da nova tarefa (antes de nextAttemptAt) não envia nem quebra.
  assert.deepEqual(await handler({ outboxId: id }), { outcome: 'not_claimed' });
});

test('erro de banco no handler → lança (rota responde 5xx)', { skip: !canRun }, async () => {
  const handler = createEmailOutboxTaskHandler({ process: async () => { throw new Error('connection refused'); }, findSchedule: async () => null });
  await assert.rejects(handler({ outboxId: randomUUID() }), /connection refused/);
});

test('falha ao enfileirar → evento confirma; rede de segurança envia (PENDING > 2 min)', { skip: !canRun }, async () => {
  const { queue } = fakeQueue(true);
  const id = await writeEmail(`test:${randomUUID()}`, { queue, env: cloudEnv });
  assert.equal((await prisma.emailOutboxMessage.findUniqueOrThrow({ where: { id } })).status, 'PENDING');

  const minPendingAgeMs = 2 * 60_000;
  assert.equal((await outbox.listPending(100, { minPendingAgeMs })).some((item) => item.id === id), false, 'PENDING recente fica para a tarefa');
  await prisma.emailOutboxMessage.update({ where: { id }, data: { createdAt: new Date(Date.now() - 3 * 60_000) } });

  const { provider, sends } = fakeProvider(async () => ({ id: 'resend-safety' }));
  const processor = new EmailOutboxProcessor(store, cipher, provider);
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const job = createEmailOutboxJob({
      store: new ScheduledLeaseStore(pool),
      listPending: async (limit) => (await outbox.listPending(limit, { minPendingAgeMs })).filter((item) => item.id === id),
      process: (outboxId) => processor.process(outboxId),
    });
    assert.equal((await job({ signal: new AbortController().signal })).processed, 1);
  } finally { await pool.end(); }
  assert.equal(sends(), 1);
  assert.equal((await prisma.emailOutboxMessage.findUniqueOrThrow({ where: { id } })).status, 'ACCEPTED');
});
