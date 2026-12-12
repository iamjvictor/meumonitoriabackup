import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { PaymentSubscriptionService } from '../application/services/payment-subscription.service.js';
import { PaymentSubscriptionController } from '../http/payment-subscription.controller.js';
import type { PaymentSubscriptionRepository } from '../infrastructure/persistence/payment-subscription.repository.js';

test('HTTP devolve 200 ao cancelar Pix mensal sem assinatura no provedor', async (t) => {
  const subscriptionId = '11111111-1111-4111-8111-111111111111', monitorId = '22222222-2222-4222-8222-222222222222';
  let saved = false, marked = false;
  const repository = {
    async findStudentIdByUserId() { return 'student'; },
    async findForStudent() { return { id: subscriptionId, studentId: 'student', providerSubscriptionId: null, isDetachedMonthlyPix: true, environment: 'SANDBOX', status: 'ACTIVE', cancelAtPeriodEnd: false, currentPeriodEnd: new Date('2026-12-31T00:00:00Z'), items: [{ id: 'item', monitorId, status: 'ACTIVE', priceCentsSnapshot: 1000 }] }; },
    async findIdempotency() { return null; }, async startIdempotency() { return true; },
    async markProviderCancellationConfirmed() { marked = true; }, async finalizeCancellation() { saved = true; },
  };
  const service = new PaymentSubscriptionService(repository, { async updateSubscription() { throw new Error('inesperado'); }, async cancelSubscription() { throw new Error('inesperado'); } });
  const controller = new PaymentSubscriptionController(repository as unknown as PaymentSubscriptionRepository, service);
  const app = Fastify();
  app.addHook('onRequest', async (request) => { request.user = { id: 'user', role: 'student' } as typeof request.user; });
  app.post('/subscriptions/:subscriptionId/items/:monitorId/cancel', controller.remove.bind(controller));
  t.after(() => app.close());
  const response = await app.inject({ method: 'POST', url: `/subscriptions/${subscriptionId}/items/${monitorId}/cancel`, headers: { 'idempotency-key': 'test-key-123' } });
  assert.equal(response.statusCode, 200); assert.equal(response.json().data.status, 'CANCEL_PENDING'); assert.equal(marked, true); assert.equal(saved, true);
});
