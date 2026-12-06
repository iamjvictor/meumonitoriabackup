import test from 'node:test';
import assert from 'node:assert/strict';
import { withScheduledLock } from '../scheduled-lock.js';
const url = process.env.SCHEDULED_TEST_DATABASE_URL;
test('postgres lock prevents overlapping executions and releases on success or error', { skip: !url }, async () => {
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const first = withScheduledLock(url!, 'email-outbox', async () => { started(); await wait; return 42; });
  await ready;
  assert.deepEqual(await withScheduledLock(url!, 'email-outbox', async () => 99), { skipped: true });
  release();
  assert.deepEqual(await first, { skipped: false, result: 42 });
  await assert.rejects(withScheduledLock(url!, 'email-outbox', async () => { throw new Error('test'); }));
  assert.deepEqual(await withScheduledLock(url!, 'email-outbox', async () => 7), { skipped: false, result: 7 });
});
