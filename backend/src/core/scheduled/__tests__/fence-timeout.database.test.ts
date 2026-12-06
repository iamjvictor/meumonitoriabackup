import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ScheduledLeaseStore } from '../scheduled-lease.js';
import { ScheduledItemError } from '../jobs/item-error.js';
import { ensureLeaseTable } from './ensure-lease-table.js';

const url = process.env.SCHEDULED_TEST_DATABASE_URL;
test.before(() => ensureLeaseTable(url));

test('E: após o timeout do withFence nenhuma gravação do efeito é commitada (antes ou depois do timeout)', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const name = `fence-timeout-${process.pid}-${Date.now()}`;
  const table = `fence_timeout_probe`;
  await pool.query(`CREATE TABLE IF NOT EXISTS ${table} (job text, phase text)`);
  const store = new ScheduledLeaseStore(pool, 200);
  const owner = await store.claim(name, 60_000);
  assert.ok(owner);
  let lateError: unknown; let lateDone!: () => void; const late = new Promise<void>((r) => { lateDone = r; });
  const error = await store.withFence(name, owner, async (client) => {
    await client.query(`INSERT INTO ${table} VALUES ($1, 'before-timeout')`, [name]);
    await new Promise((r) => setTimeout(r, 500)); // passa do timeout de 200 ms
    try {
      await client.query(`INSERT INTO ${table} VALUES ($1, 'after-timeout')`, [name]);
      await client.query('COMMIT');
    } catch (e) { lateError = e; } finally { lateDone(); }
  }).catch((e) => e);
  assert.ok(error instanceof ScheduledItemError);
  await late;
  assert.ok(lateError, 'query após o timeout deveria falhar');
  const rows = await pool.query(`SELECT phase FROM ${table} WHERE job = $1`, [name]);
  assert.deepEqual(rows.rows, []);
  // O lease não ficou preso: o renew passa logo depois.
  assert.equal(await store.renew(name, owner, 60_000), true);
  await store.release(name, owner);
  await pool.query(`DELETE FROM ${table} WHERE job = $1`, [name]);
  await pool.end();
});
