import assert from 'node:assert/strict';
import test from 'node:test';
import { listSubscriptionCharges } from '../infrastructure/providers/asaas/asaas-subscription-charges.js';

function fakeClient(pages: unknown[], advance?: () => void) {
  const calls: Array<{ path: string; timeoutMs?: number }> = [];
  return {
    calls,
    request: async <T>(path: string, options: { timeoutMs?: number }) => {
      calls.push({ path, timeoutMs: options.timeoutMs });
      advance?.();
      return pages.shift() as T;
    },
  };
}

const first = { id: 'payment-first', dueDate: '2026-09-10' };
const second = { id: 'payment-second', dueDate: '2026-10-10' };

test('lista páginas com avanço real e limita cada requisição ao tempo restante', async () => {
  let now = 0;
  const client = fakeClient([{ data: [first], hasMore: true }, { data: [second], hasMore: false }], () => { now += 4500; });
  assert.deepEqual((await listSubscriptionCharges(client, 'sub/test', { now: () => now })).map(({ id }) => id), [first.id, second.id]);
  assert.deepEqual(client.calls, [
    { path: '/subscriptions/sub%2Ftest/payments?limit=100&offset=0', timeoutMs: 15000 },
    { path: '/subscriptions/sub%2Ftest/payments?limit=100&offset=1', timeoutMs: 10500 },
  ]);
});

test('rejeita página incompleta, vazia com hasMore, repetida ou data inválida', async () => {
  for (const pages of [
    [{ data: [first] }],
    [{ data: [], hasMore: true }],
    [{ data: [first], hasMore: true }, { data: [first], hasMore: false }],
    [{ data: [{ ...first, dueDate: '2026-02-31' }], hasMore: false }],
  ]) {
    await assert.rejects(listSubscriptionCharges(fakeClient(pages), 'sub'), { name: 'TransientAsaasListError' });
  }
});

test('interrompe ao atingir o limite de páginas ou prazo total', async () => {
  await assert.rejects(listSubscriptionCharges(fakeClient([{ data: [first], hasMore: true }]), 'sub', { maxPages: 1 }), /page limit/);
  let now = 0;
  const client = fakeClient([{ data: [first], hasMore: false }], () => { now = 15001; });
  await assert.rejects(listSubscriptionCharges(client, 'sub', { now: () => now }), /time budget/);
});
