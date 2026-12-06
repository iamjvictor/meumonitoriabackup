import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { SCHEDULED_NAMES } from '../scheduled-routes.js';
import { startScheduledInterval } from '../scheduled-mode.js';

test('worker.ts registra somente timers no modo worker com os intervalos atuais', async () => {
  const source = await readFile(path.resolve(import.meta.dirname, '../../../worker.ts'), 'utf8');
  const expected: Record<(typeof SCHEDULED_NAMES)[number], number | null> = {
    'email-outbox': 5_000,
    'payment-webhooks-recovery': 60_000,
    'payment-account-webhooks-sync': 60_000,
    'question-bank-recovery': 30_000,
    'chat-images-cleanup': 3_600_000,
    'daily-challenge': null,
  };
  for (const [name, milliseconds] of Object.entries(expected) as [keyof typeof expected, number | null][]) {
    const key = `SCHEDULED_${name.replaceAll('-', '_').toUpperCase()}_MODE`;
    let registered = 0; let interval = 0;
    const timer = ((_fn: TimerHandler, ms?: number) => { registered += 1; interval = ms ?? 0; return 42 as unknown as ReturnType<typeof setInterval>; }) as unknown as typeof setInterval;
    if (milliseconds === null) {
      assert.match(source, /scheduledMode\('daily-challenge'\) === 'http' \? null : startDailyChallengeScheduler\(\)/);
      assert.equal(registered, 0);
      continue;
    }
    assert.match(source, new RegExp(`startScheduledInterval\\('${name}'`));
    assert.equal(startScheduledInterval(name, async () => {}, milliseconds, { [key]: 'http' }, timer), null);
    assert.equal(registered, 0);
    startScheduledInterval(name, async () => {}, milliseconds, { [key]: 'worker' }, timer);
    assert.equal(registered, 1);
    assert.equal(interval, milliseconds);
  }
});
