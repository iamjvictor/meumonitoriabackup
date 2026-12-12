import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { prisma } from '../../../lib/prisma.js';
import { PaymentSubscriptionRepository } from '../infrastructure/persistence/payment-subscription.repository.js';

test('identifica Pix avulso mensal pelo fingerprint e não confunde cartão', async (t) => {
  const old = prisma.paymentSubscription.findFirst;
  t.after(() => { prisma.paymentSubscription.findFirst = old; });
  const monitorId = 'monitor-1';
  const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
  let fingerprint = hash({ monitorId, interval: 'MONTHLY', billingType: 'PIX' });
  let interval = 'MONTHLY';
  prisma.paymentSubscription.findFirst = (async () => ({ items: [{ monitorId }], order: { requestFingerprint: fingerprint, billingInterval: interval } })) as unknown as typeof prisma.paymentSubscription.findFirst;
  const repository = new PaymentSubscriptionRepository('sandbox');
  assert.equal((await repository.findForStudent('sub', 'student'))?.isDetachedMonthlyPix, true);
  fingerprint = hash({ monitorId });
  assert.equal((await repository.findForStudent('sub', 'student'))?.isDetachedMonthlyPix, false);
  fingerprint = hash({ monitorId, interval: 'MONTHLY', billingType: 'PIX' }); interval = 'ANNUAL';
  assert.equal((await repository.findForStudent('sub', 'student'))?.isDetachedMonthlyPix, false);
  assert.equal((await repository.findForStudent('sub', 'student'))?.isDetachedAnnualPix, false);
  fingerprint = hash({ monitorId, interval: 'ANNUAL', billingType: 'PIX' });
  assert.equal((await repository.findForStudent('sub', 'student'))?.isDetachedAnnualPix, true);
  fingerprint = hash({ monitorId, interval: 'ANNUAL' });
  assert.equal((await repository.findForStudent('sub', 'student'))?.isDetachedAnnualPix, false);
});

test('persistência serializa cancelamento com webhook do mesmo pedido', async (t) => {
  const old = prisma.$transaction;
  t.after(() => { prisma.$transaction = old; });
  const calls: string[] = [];
  const tx = {
    paymentSubscription: {
      async findFirstOrThrow() { calls.push('find'); return { orderId: 'order-1' }; },
      async update() { calls.push('subscription'); },
    },
    async $queryRaw(_parts: TemplateStringsArray, key: string) { calls.push(`lock:${key}`); },
    paymentSubscriptionItem: { async update() { calls.push('item'); } },
    paymentAuditEntry: { async create() { calls.push('audit'); } },
    paymentIdempotencyKey: { async updateMany() { calls.push('idempotency'); return { count: 1 }; } },
  };
  prisma.$transaction = (async (fn: (client: unknown) => Promise<unknown>) => fn(tx)) as typeof prisma.$transaction;
  await new PaymentSubscriptionRepository('sandbox').finalizeCancellation({ itemId: 'i', studentId: 's', subscriptionId: 'sub', monitorId: 'm', actorUserId: 'u', cancelEntireSubscription: true, endsAt: null, idempotencyKey: 'key' });
  assert.deepEqual(calls, ['find', 'lock:payment-order:order-1', 'item', 'subscription', 'audit', 'idempotency']);
});
