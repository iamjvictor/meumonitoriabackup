import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { FakeClock } from './helpers/fake-clock.js';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { InMemoryProcessedTaskStore, PrismaProcessedTaskStore, runIdempotent, TaskLeaseLostError, type ProcessedTaskStore } from '../processed-tasks.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


/** Cenário do QA 2: renovação falha (banco indisponível) até o lease vencer; segunda entrega readquire. */
/** realLeaseWaitMs: o store Postgres vence o lease por now() do banco, que o relógio falso não controla. */
async function scenario(base: ProcessedTaskStore, key: string, realLeaseWaitMs = 0) {
  const clock = new FakeClock();
  let renewFails = true;
  const store: ProcessedTaskStore = {
    claim: (...a) => base.claim(...a),
    renew: async (...a) => { if (renewFails) throw new Error('db indisponível'); return base.renew(...a); },
    complete: (...a) => base.complete(...a),
    fail: (...a) => base.fail(...a),
  };
  const LEASE = 300;
  let effects = 0; let firstAbortedAt = 0;
  let markStarted!: () => void;
  const handlerStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const handler = async (signal: AbortSignal) => {
    signal.addEventListener('abort', () => { firstAbortedAt ||= clock.now(); });
    markStarted();
    clock.tick(LEASE * 1.5); // trabalho longo; sem renovação, o watchdog aborta antes do vencimento do lease
    signal.throwIfAborted(); // guarda antes do efeito
    effects += 1;
  };
  const first = runIdempotent(store, 'monitor-documents', key, handler, { leaseMs: LEASE, clock });
  const firstOutcome = first.then(() => null, (error: unknown) => error);
  await handlerStarted;              // claim concluído, handler em execução (independe da latência do banco)
  const firstError = await firstOutcome; // primeira entrega parou e liberou a tarefa (FAILED) antes da segunda
  if (realLeaseWaitMs > 0) await new Promise((resolve) => setTimeout(resolve, realLeaseWaitMs));
  renewFails = false;
  const secondClaimAt = clock.now() + 1;
  // Lease longo na segunda entrega: sob carga, um lease de 300 ms em tempo real abortaria a própria execução legítima.
  const second = await runIdempotent(store, 'monitor-documents', key, async (signal) => { signal.throwIfAborted(); effects += 1; }, { leaseMs: 30_000 });
  assert.ok(firstError instanceof TaskLeaseLostError);
  assert.equal(second.skipped, false);
  assert.ok(firstAbortedAt > 0 && firstAbortedAt < secondClaimAt, 'primeira entrega abortou antes da readquisição');
  assert.equal(effects, 1);
  const third = await runIdempotent(store, 'monitor-documents', key, async () => { effects += 1; }, { leaseMs: LEASE, clock });
  assert.deepEqual(third, { skipped: true });
  assert.equal(effects, 1);
}

test('heartbeat falhando até vencer o lease: efeito aplicado 1x (memória)', async () => {
  await scenario(new InMemoryProcessedTaskStore(), 'qa-heartbeat');
});

test('renovação recusada (outro dono) aborta imediatamente', async () => {
  const base = new InMemoryProcessedTaskStore(); let aborted = false;
  const run = runIdempotent(base, 'monitor-weekly-simulations', 'k', async (signal) => {
    base.rows.get('monitor-weekly-simulations\0k')!.owner = 'outro';
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(); }));
    signal.throwIfAborted();
  }, { leaseMs: 100 });
  await assert.rejects(run, (e) => e instanceof TaskLeaseLostError);
  assert.ok(aborted);
});

const url = process.env.PROCESSED_TASKS_TEST_DATABASE_URL;
test('heartbeat falhando até vencer o lease: efeito aplicado 1x (Postgres real)', { skip: !url && 'defina PROCESSED_TASKS_TEST_DATABASE_URL' }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const key = `qa-heartbeat-${randomUUID()}`;
    await scenario(new PrismaProcessedTaskStore(db as never), key);
    const row = await pool.query('SELECT status, attempts FROM processed_tasks WHERE idempotency_key = $1', [key]);
    assert.deepEqual(row.rows[0], { status: 'DONE', attempts: 2 });
  } finally { await db.$disconnect(); await pool.end(); }
});

import { createDocumentHandler, createWeeklySimulationHandler } from '../handlers/handlers.js';
import { WeeklySimulationWorkerService } from '../../../modules/weekly-simulations/services/weekly-simulation-worker.service.js';

/** Cenário do QA 2 com o handler real de documento: serviço longo grava após o trabalho (checkpoint antes da gravação, como DocumentWorkerService). */
test('handler real de documento: heartbeat falhando, serviço longo → 1 efeito e sem markFailed da execução abortada', async () => {
  const base = new InMemoryProcessedTaskStore(); let renewFails = true; let writes = 0; let markFailed = 0;
  const store: ProcessedTaskStore = { claim: (...a) => base.claim(...a), renew: async (...a) => { if (renewFails) throw new Error('db'); return base.renew(...a); }, complete: (...a) => base.complete(...a), fail: (...a) => base.fail(...a) };
  const service = { async process(_id: string, ctx: { signal?: AbortSignal }) { await sleep(450); ctx.signal?.throwIfAborted(); writes += 1; } };
  const handler = createDocumentHandler(service, async () => { markFailed += 1; });
  const LEASE = 300;
  const first = runIdempotent(store, 'monitor-documents', 'doc-1', (signal) => handler({ documentId: 'doc-1' }, { attempt: 5, maxAttempts: 5, signal }), { leaseMs: LEASE });
  await sleep(LEASE + 100); renewFails = false;
  const fast = { async process(_id: string, ctx: { signal?: AbortSignal }) { ctx.signal?.throwIfAborted(); writes += 1; } };
  await runIdempotent(store, 'monitor-documents', 'doc-1', (signal) => createDocumentHandler(fast, async () => { markFailed += 1; })({ documentId: 'doc-1' }, { attempt: 1, signal }), { leaseMs: LEASE });
  await assert.rejects(first, (e) => e instanceof TaskLeaseLostError);
  assert.equal(writes, 1); assert.equal(markFailed, 0);
});

test('handler de documento: abort depois do serviço retornar não grava DONE', async () => {
  const controller = new AbortController();
  const handler = createDocumentHandler({ async process() { controller.abort(new TaskLeaseLostError()); } }, async () => {});
  await assert.rejects(handler({ documentId: 'd' }, { attempt: 1, signal: controller.signal }), (e) => e instanceof TaskLeaseLostError);
});

test('simulado real: execução abortada não grava nem marca FAILED', async () => {
  const calls: string[] = [];
  const repository = {
    markProcessing: async () => { calls.push('markProcessing'); },
    getGenerationContext: async () => { throw new Error('não deveria chegar aqui'); },
    saveGenerated: async () => { calls.push('saveGenerated'); },
    markFailed: async () => { calls.push('markFailed'); },
  };
  const service = new WeeklySimulationWorkerService(repository as never, {} as never);
  const controller = new AbortController();
  repository.getGenerationContext = async () => { controller.abort(new TaskLeaseLostError()); throw new Error('falha qualquer'); };
  await assert.rejects(createWeeklySimulationHandler(service)({ simulationId: 's' }, { attempt: 1, signal: controller.signal }));
  assert.deepEqual(calls, ['markProcessing']);
});

test('lease calculado pelo relógio do banco: relógio da aplicação adiantado não readquire (Postgres real)', { skip: !url && 'defina PROCESSED_TASKS_TEST_DATABASE_URL' }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  const realNow = Date.now;
  try {
    const store = new PrismaProcessedTaskStore(db as never);
    const key = `skew-${randomUUID()}`;
    assert.equal((await store.claim('monitor-documents', key, 60_000)).status, 'claimed');
    Date.now = () => realNow() + 10 * 60_000; // aplicação 10 min adiantada
    assert.equal((await store.claim('monitor-documents', key, 60_000)).status, 'busy');
  } finally { Date.now = realNow; await db.$disconnect(); await pool.end(); }
});

import { createQuestionBankHandler } from '../handlers/handlers.js';
import { QuestionBankMaterializationWorkerService } from '../../../modules/question-bank/services/question-bank-materialization-worker.service.js';

test('banco de questões real: abort durante a materialização não finaliza nem marca retry', async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const repository = {
    findQuestionBankMaterializationWork: async () => ({ id: 'run', status: 'PENDING', monitor: { id: 'm', teacherId: 't', subjects: [] } }),
    markQuestionBankMaterializationProcessing: async () => { calls.push('claim'); return { count: 1 }; },
    updateQuestionBankMaterializationProgress: async () => { calls.push('progress'); },
    finishQuestionBankMaterialization: async () => { calls.push('finish'); },
    markQuestionBankMaterializationRetrying: async () => { calls.push('retrying'); },
  };
  const materializer = { materialize: async (_input: unknown, onProgress: (p: unknown) => Promise<void>) => {
    controller.abort(new TaskLeaseLostError());
    await onProgress({ processed: 1 });
    return { processed: 1, created: 1, updated: 0, skipped: 0, failures: [] };
  } };
  const service = new QuestionBankMaterializationWorkerService(repository as never, materializer as never);
  await assert.rejects(createQuestionBankHandler(service)({ runId: 'run' }, { attempt: 1, maxAttempts: 5, signal: controller.signal }), (e) => e instanceof TaskLeaseLostError);
  assert.deepEqual(calls, ['claim']);
});
