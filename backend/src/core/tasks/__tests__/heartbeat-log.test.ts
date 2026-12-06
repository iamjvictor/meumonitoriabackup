import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScheduledLease, type ScheduledLeaseStore } from '../../scheduled/scheduled-lease.js';
import { logHeartbeatError } from '../heartbeat-log.js';

test('F: logHeartbeatError escreve uma linha JSON com evento, campos e erro', (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (line: string) => { lines.push(line); });
  logHeartbeatError('x.renew_failed', { job: 'j' }, Object.assign(new Error('boom'), { code: '08006' }));
  const parsed = JSON.parse(lines[0]!);
  assert.equal(parsed.level, 'error'); assert.equal(parsed.event, 'x.renew_failed'); assert.equal(parsed.job, 'j');
  assert.deepEqual(parsed.error, { name: 'Error', message: 'boom', code: '08006' });
});

test('F: falha de renovação do lease agendado é logada em JSON, não engolida', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (line: string) => { lines.push(line); });
  let renews = 0;
  const store = {
    claim: async () => 'owner-1', release: async () => undefined,
    renew: async () => { renews++; if (renews === 1) throw new Error('renew down'); return true; },
  } as unknown as ScheduledLeaseStore;
  await runScheduledLease(store, 'email-outbox', async () => { await new Promise((r) => setTimeout(r, 60)); return 1; }, { leaseMs: 1000, heartbeatMs: 20 });
  const logged = lines.map((l) => JSON.parse(l)).find((l) => l.event === 'scheduled.lease_renew_failed');
  assert.ok(logged, lines.join('\n'));
  assert.equal(logged.job, 'email-outbox'); assert.equal(logged.error.message, 'renew down');
});
