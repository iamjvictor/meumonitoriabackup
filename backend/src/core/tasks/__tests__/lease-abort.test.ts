import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { InMemoryProcessedTaskStore, PrismaProcessedTaskStore, runIdempotent, TaskLeaseLostError, type ProcessedTaskStore } from '../processed-tasks.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cenário do QA 2: renovação falha (banco indisponível) até o lease vencer; segunda entrega readquire. */
async function scenario(base: ProcessedTaskStore, key: string) {
  let renewFails = true;
  const store: ProcessedTaskStore = {
    claim: (...a) => base.claim(...a),
    renew: async (...a) => { if (renewFails) throw new Error('db indisponível'); return base.renew(...a); },
    complete: (...a) => base.complete(...a),
    fail: (...a) => base.fail(...a),
  };
  const LEASE = 300;
  let effects = 0; let firstAbortedAt = 0;
  const handler = async (signal: AbortSignal) => {
    signal.addEventListener('abort', () => { firstAbortedAt ||= Date.now(); });
    await sleep(LEASE * 1.5); // trabalho longo; o lease venceria no meio
    signal.throwIfAborted(); // guarda antes do efeito
    effects += 1;
  };
  const first = runIdempotent(store, 'monitor-documents', key, handler, { leaseMs: LEASE });
  await sleep(LEASE + 100); // lease já vencido no store
  renewFails = false;
  const secondClaimAt = Date.now();
  const second = await runIdempotent(store, 'monitor-documents', key, async (signal) => { signal.throwIfAborted(); effects += 1; }, { leaseMs: LEASE });
  await assert.rejects(first, (e) => e instanceof TaskLeaseLostError);
  assert.equal(second.skipped, false);
  assert.ok(firstAbortedAt > 0 && firstAbortedAt < secondClaimAt, 'primeira entrega abortou antes da readquisição');
  assert.equal(effects, 1);
  const third = await runIdempotent(store, 'monitor-documents', key, async () => { effects += 1; }, { leaseMs: LEASE });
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
    const key = `qa-heartbeat-${Date.now()}`;
    await scenario(new PrismaProcessedTaskStore(db as never), key);
    const row = await pool.query('SELECT status, attempts FROM processed_tasks WHERE idempotency_key = $1', [key]);
    assert.deepEqual(row.rows[0], { status: 'DONE', attempts: 2 });
  } finally { await db.$disconnect(); await pool.end(); }
});
