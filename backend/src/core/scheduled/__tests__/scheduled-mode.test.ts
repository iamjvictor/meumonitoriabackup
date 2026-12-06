import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEDULED_NAMES } from '../scheduled-routes.js';
import { scheduledMode, startScheduledInterval } from '../scheduled-mode.js';

test('each routine defaults to worker; http disables registration and invalid values fail', () => {
  for (const name of SCHEDULED_NAMES) {
    const key = `SCHEDULED_${name.replaceAll('-', '_').toUpperCase()}_MODE`;
    assert.equal(scheduledMode(name, {}), 'worker');
    assert.equal(scheduledMode(name, { [key]: 'http' }), 'http');
    assert.throws(() => scheduledMode(name, { [key]: 'invalid' }));
    let starts = 0;
    const timer = (() => { starts++; return 1 as never; }) as typeof setInterval;
    assert.equal(startScheduledInterval(name, async () => {}, 1000, { [key]: 'http' }, timer), null);
    startScheduledInterval(name, async () => {}, 1000, {}, timer);
    assert.equal(starts, 1);
  }
});
