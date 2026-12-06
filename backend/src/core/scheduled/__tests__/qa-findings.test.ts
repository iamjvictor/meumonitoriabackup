import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asItemError, ScheduledItemError } from '../jobs/item-error.js';
import { ScheduledLeaseStore, ScheduledEffectTimeoutError } from '../scheduled-lease.js';

test('erro de item com "pool"/"database" na mensagem continua erro de item; infra por code/name propaga', () => {
  assert.ok(asItemError(new Error('Invalid recipient: user@pool.example')) instanceof ScheduledItemError);
  assert.ok(asItemError(new Error('database name invalid in payload')) instanceof ScheduledItemError);
  assert.throws(() => asItemError(Object.assign(new Error('x'), { code: '08006' })));
  assert.throws(() => asItemError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })));
});

test('efeito lento dentro de withFence vira erro de item por timeout e destrói a conexão', async () => {
  const queries: string[] = [];
  const client = { query: async (sql: string) => { queries.push(sql.split(' ')[0]!); return { rowCount: 1 }; }, release: (err?: Error) => { queries.push(err ? 'DESTROY' : 'RELEASE'); } };
  const store = new ScheduledLeaseStore({ connect: async () => client } as never, 50);
  const error = await store.withFence('email-outbox', 'o', () => new Promise((r) => setTimeout(r, 500))).catch((e) => e);
  assert.ok(error instanceof ScheduledItemError);
  assert.ok((error as ScheduledItemError).cause instanceof ScheduledEffectTimeoutError);
  assert.deepEqual(queries, ['BEGIN', 'SELECT', 'DESTROY']);
});
