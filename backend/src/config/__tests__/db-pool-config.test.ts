import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDatabasePoolOptions, databasePoolConfigSchema } from '../db-pool-config.js';

test('uses the PostgreSQL pool defaults without extra environment settings', () => {
  const config = databasePoolConfigSchema.parse({});
  assert.equal(config.DB_POOL_MAX, 10);
  assert.equal(config.DB_POOL_IDLE_TIMEOUT_MS, 10_000);
  assert.deepEqual(buildDatabasePoolOptions('postgresql://localhost/test', config), {
    connectionString: 'postgresql://localhost/test',
    max: 10,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });
});

test('passes DB_POOL_MAX=5 to the PostgreSQL pool options', () => {
  const config = databasePoolConfigSchema.parse({ DB_POOL_MAX: '5' });
  assert.equal(buildDatabasePoolOptions('postgresql://localhost/test', config).max, 5);
});

test('rejects invalid pool maximum values', () => {
  for (const value of ['0', '21', '2.5', 'not-a-number']) {
    assert.equal(databasePoolConfigSchema.safeParse({ DB_POOL_MAX: value }).success, false, value);
  }
});

test('keeps existing lower caps for specialized pools while sharing timeouts', () => {
  const config = databasePoolConfigSchema.parse({});
  const options = buildDatabasePoolOptions('postgresql://localhost/test', config, 2);
  assert.equal(options.max, 2);
  assert.equal(options.idleTimeoutMillis, 10_000);
  assert.equal(options.connectionTimeoutMillis, 10_000);
});

test('respects DB_POOL_MAX=1 below both specialized pool caps', () => {
  const config = databasePoolConfigSchema.parse({ DB_POOL_MAX: '1' });
  assert.equal(buildDatabasePoolOptions('postgresql://localhost/test', config, 2).max, 1);
  assert.equal(buildDatabasePoolOptions('postgresql://localhost/test', config, 3).max, 1);
});
