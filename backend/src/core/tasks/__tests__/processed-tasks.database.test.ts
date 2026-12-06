import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaProcessedTaskStore, runIdempotent, TaskInProgressError } from '../processed-tasks.js';

const url = process.env.PROCESSED_TASKS_TEST_DATABASE_URL;

test('PrismaProcessedTaskStore: concluir 1x, ocupado, falha libera retentativa, lease vencido reassume', { skip: !url && 'defina PROCESSED_TASKS_TEST_DATABASE_URL' }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  const store = new PrismaProcessedTaskStore(db as never);
  const key = `k-${Date.now()}`;
  try {
    let effects = 0;
    const results = await Promise.allSettled([1, 2, 3].map(() => runIdempotent(store, 'monitor-documents', key, async () => { effects += 1; await new Promise((r) => setTimeout(r, 50)); })));
    assert.equal(effects, 1);
    assert.equal(results.filter((r) => r.status === 'rejected' && r.reason instanceof TaskInProgressError).length, 2);
    assert.deepEqual(await runIdempotent(store, 'monitor-documents', key, async () => { effects += 1; }), { skipped: true });

    const failing = `${key}-f`;
    await assert.rejects(runIdempotent(store, 'monitor-weekly-simulations', failing, async () => { throw new Error('x'); }));
    const retried = await runIdempotent(store, 'monitor-weekly-simulations', failing, async () => 'ok');
    assert.deepEqual(retried, { skipped: false, result: 'ok' });

    const stale = `${key}-s`;
    assert.equal(await store.claim('monitor-question-bank-materialization', stale, -1000), 'claimed');
    assert.equal(await store.claim('monitor-question-bank-materialization', stale, 60_000), 'claimed');
    assert.equal(await store.claim('monitor-question-bank-materialization', stale, 60_000), 'busy');
    const rows = await pool.query('SELECT status, attempts FROM processed_tasks WHERE idempotency_key = $1', [failing]);
    assert.deepEqual(rows.rows[0], { status: 'DONE', attempts: 2 });
  } finally {
    await db.$disconnect(); await pool.end();
  }
});
