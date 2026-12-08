import assert from 'node:assert/strict';
import test from 'node:test';
import { bullMqPrefix, environmentScopedRedisKey } from '../redis-environment.js';

test('production keeps the legacy Redis key while sandbox is namespaced', () => {
  const legacyKey = 'chat:history:v1:student-1:monitor-1:subject-1';

  assert.equal(environmentScopedRedisKey(legacyKey, 'production'), legacyKey);
  assert.equal(environmentScopedRedisKey(legacyKey, 'sandbox'), `sandbox:${legacyKey}`);
});

test('BullMQ keeps the production prefix and isolates sandbox queues', () => {
  assert.equal(bullMqPrefix('production'), 'bull');
  assert.equal(bullMqPrefix('sandbox'), 'sandbox:bull');
});

test('missing environment fails closed instead of sharing a Redis namespace', () => {
  assert.throws(() => environmentScopedRedisKey('chat:history:v1:conversation', undefined as never), /must be explicitly set/);
  assert.throws(() => bullMqPrefix(undefined as never), /must be explicitly set/);
});
