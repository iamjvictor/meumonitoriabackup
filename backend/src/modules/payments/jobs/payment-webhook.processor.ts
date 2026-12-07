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

/** Mesma composição usada antes no worker.ts; compartilhada pelo Worker BullMQ e pela rota interna. */
export function createPaymentWebhookProcessor(redis: Redis, repository = new PrismaPaymentWebhookRepository(env.ASAAS_ENV.toUpperCase())) {
  const emailOutboxCipher = env.EMAIL_ENABLED ? new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!) : null;
  const emailEnvironment = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION';
  const emailOutboxRepository = emailOutboxCipher ? new EmailOutboxRepository(emailOutboxCipher, undefined, emailEnvironment) : null;
  const sponsoredSeatEmailIntents = emailOutboxRepository && env.EMAIL_FROM && env.PUBLIC_FRONT_URL
    ? new SponsoredSeatEmailIntents(emailOutboxRepository, { from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL, environment: env.ASAAS_ENV.toUpperCase() })
    : undefined;
  const entitlementCache = new RedisEntitlementCache(redis, env.ASAAS_ENV);
  const useCase = new ProcessPaymentWebhookUseCase(repository, new PaymentAccountRepository(), new PaymentEventRepository(sponsoredSeatEmailIntents, new PurchaseEmailIntents({ outbox: emailOutboxRepository ?? undefined, from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL })), async (studentId, reason) => {
    await entitlementCache.invalidateOrThrow(studentId);
    console.log('Snapshot de acesso invalidado após webhook', { event: 'access.snapshot_invalidated', studentId, reason });
  });
  return { useCase, repository, emailOutboxRepository };
}

export function createPaymentWebhookTaskHandler(useCase: Pick<ProcessPaymentWebhookUseCase, 'execute'>): TaskHandler<'payments-webhooks'> {
  return async ({ eventId }) => useCase.execute(eventId);
}
