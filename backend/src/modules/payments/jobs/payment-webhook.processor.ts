import type { Redis } from 'ioredis';
import { env } from '../../../config/env.js';
import { ProcessPaymentWebhookUseCase } from '../application/commands/process-webhook.use-case.js';
import { PaymentAccountRepository } from '../infrastructure/persistence/payment-account.repository.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { PrismaPaymentWebhookRepository } from '../infrastructure/persistence/prisma-webhook.repository.js';
import { SponsoredSeatEmailIntents } from '../infrastructure/persistence/sponsored-seat-email-intents.js';
import { PurchaseEmailIntents } from '../infrastructure/persistence/purchase-email-intents.js';
import { RedisEntitlementCache } from '../../access/infrastructure/redis-entitlement-cache.js';
import { EmailOutboxCipher } from '../../email/outbox-crypto.js';
import { EmailOutboxRepository } from '../../email/outbox.repository.js';
import type { TaskHandler } from '../../../core/tasks/task-queue.js';
import { AsaasHttpClient } from '../infrastructure/providers/asaas/asaas-http.client.js';
import { getAsaasBaseUrl, selectAsaasApiKey } from '../infrastructure/providers/asaas/asaas.config.js';
import type { SubscriptionChargesLister } from '../infrastructure/persistence/payment-event.repository.js';

/** Cobranças de uma assinatura no Asaas, na conta da plataforma (os checkouts usam a chave da plataforma). */
export function createAsaasSubscriptionChargesLister(): SubscriptionChargesLister | undefined {
  const apiKey = selectAsaasApiKey(env.ASAAS_ENV, { sandbox: env.ASAAS_API_KEY_SANDBOX, production: env.ASAAS_API_KEY });
  if (!apiKey) return undefined;
  const client = new AsaasHttpClient({ apiKey, baseUrl: getAsaasBaseUrl(env.ASAAS_ENV), environment: env.ASAAS_ENV, timeoutMs: env.ASAAS_HTTP_TIMEOUT_MS });
  return async (providerSubscriptionId) => {
    const charges: Array<{ id: string; dueDate: Date | null }> = [];
    for (let offset = 0; ; offset += 100) {
      const page = await client.request<{ data?: unknown; hasMore?: boolean }>(`/subscriptions/${encodeURIComponent(providerSubscriptionId)}/payments?limit=100&offset=${offset}`, { method: 'GET' });
      if (!Array.isArray(page?.data)) throw new Error('Incomplete Asaas subscription payments response');
      for (const entry of page.data) {
        const charge = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
        if (typeof charge.id !== 'string' || !charge.id) continue;
        const dueDate = typeof charge.dueDate === 'string' ? new Date(charge.dueDate) : null;
        charges.push({ id: charge.id, dueDate: dueDate && !Number.isNaN(dueDate.getTime()) ? dueDate : null });
      }
      if (!page.hasMore) return charges;
    }
  };
}


/** Mesma composição usada antes no worker.ts; compartilhada pelo Worker BullMQ e pela rota interna. */
export function createPaymentWebhookProcessor(redis: Redis, repository = new PrismaPaymentWebhookRepository(env.ASAAS_ENV.toUpperCase())) {
  const emailOutboxCipher = env.EMAIL_ENABLED ? new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!) : null;
  const emailEnvironment = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION';
  const emailOutboxRepository = emailOutboxCipher ? new EmailOutboxRepository(emailOutboxCipher, undefined, emailEnvironment) : null;
  const sponsoredSeatEmailIntents = emailOutboxRepository && env.EMAIL_FROM && env.PUBLIC_FRONT_URL
    ? new SponsoredSeatEmailIntents(emailOutboxRepository, { from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL, environment: env.ASAAS_ENV.toUpperCase() })
    : undefined;
  const entitlementCache = new RedisEntitlementCache(redis, env.ASAAS_ENV);
  const purchaseEmailIntents = new PurchaseEmailIntents({ outbox: emailOutboxRepository ?? undefined, from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL });
  const paymentEvents = new PaymentEventRepository(sponsoredSeatEmailIntents, purchaseEmailIntents, createAsaasSubscriptionChargesLister());
  const useCase = new ProcessPaymentWebhookUseCase(repository, new PaymentAccountRepository(), paymentEvents, async (studentId, reason) => {
    await entitlementCache.invalidateOrThrow(studentId);
    console.log('Snapshot de acesso invalidado após webhook', { event: 'access.snapshot_invalidated', studentId, reason });
  });
  return { useCase, repository, emailOutboxRepository };
}

export function createPaymentWebhookTaskHandler(useCase: Pick<ProcessPaymentWebhookUseCase, 'execute'>): TaskHandler<'payments-webhooks'> {
  return async ({ eventId }) => useCase.execute(eventId);
}
