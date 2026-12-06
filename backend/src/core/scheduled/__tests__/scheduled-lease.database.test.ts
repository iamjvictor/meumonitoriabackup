import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ScheduledLeaseStore, ScheduledLeaseLostError } from '../scheduled-lease.js';

const url = process.env.SCHEDULED_TEST_DATABASE_URL;
test('expired owner cannot write after another owner claims the routine', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  await pool.query(`CREATE TABLE IF NOT EXISTS scheduled_job_leases (name text PRIMARY KEY, owner text NOT NULL, lease_until timestamptz NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS scheduled_test_effects (id text PRIMARY KEY)`);
  const store = new ScheduledLeaseStore(pool);
  const name = `test-${Date.now()}`;
  const first = await store.claim(name, 30000); assert.ok(first);
  assert.equal(await store.claim(name, 30000), null);
  await pool.query('UPDATE scheduled_job_leases SET lease_until = now() - interval \'1 second\' WHERE name = $1', [name]);
  const second = await store.claim(name, 30000); assert.ok(second);
  await assert.rejects(store.withFence(name, first, (client) => client.query('INSERT INTO scheduled_test_effects VALUES ($1)', [name])), ScheduledLeaseLostError);
  await store.withFence(name, second, (client) => client.query('INSERT INTO scheduled_test_effects VALUES ($1)', [name]));
  assert.equal(Number((await pool.query('SELECT count(*) AS n FROM scheduled_test_effects WHERE id = $1', [name])).rows[0].n), 1);
  await pool.end();
});

test('renewal failure aborts the current run and prevents success', { skip: !url }, async () => {
  const { runScheduledLease } = await import('../scheduled-lease.js');
  const pool = new pg.Pool({ connectionString: url });
  const store = new ScheduledLeaseStore(pool);
  const name = `abort-${Date.now()}`;
  await assert.rejects(runScheduledLease(store, name, async (signal, owner) => {
    await pool.query('UPDATE scheduled_job_leases SET owner = $2 WHERE name = $1', [name, `${owner}-replacement`]);
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }, { leaseMs: 100, heartbeatMs: 10 }), ScheduledLeaseLostError);
  await pool.end();
});

test('claim waits for an in-flight fenced transaction before taking over', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const store = new ScheduledLeaseStore(pool);
  const name = `serial-${Date.now()}`;
  const owner = await store.claim(name, 500); assert.ok(owner);
  let ready!: () => void; let release!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const fenced = store.withFence(name, owner, async () => { ready(); await wait; });
  await started;
  await new Promise((resolve) => setTimeout(resolve, 550));
  let completed = false;
  const takeover = store.claim(name, 30000).then((value) => { completed = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(completed, false);
  release(); await fenced; assert.ok(await takeover);
  await pool.end();
});
