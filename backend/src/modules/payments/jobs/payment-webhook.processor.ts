import type { Redis } from 'ioredis';
import { env } from '../../../config/env.js';
import { ProcessPaymentWebhookUseCase } from '../application/commands/process-webhook.use-case.js';
import { PaymentAccountRepository } from '../infrastructure/persistence/payment-account.repository.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { PrismaPaymentWebhookRepository } from '../infrastructure/persistence/prisma-webhook.repository.js';
import { SponsoredSeatEmailIntents } from '../infrastructure/persistence/sponsored-seat-email-intents.js';
import { PurchaseEmailIntents } from '../infrastructure/persistence/purchase-email-intents.js';
import { CoursePurchaseWebhookHandler } from '../../video-courses/purchases/course-purchase.webhook.js';
import { RedisEntitlementCache } from '../../access/infrastructure/redis-entitlement-cache.js';
import { EmailOutboxCipher } from '../../email/outbox-crypto.js';
import { EmailOutboxRepository } from '../../email/outbox.repository.js';
import { TransientEmailError } from '../../email/transient-email-error.js';
import type { TaskHandler } from '../../../core/tasks/task-queue.js';
import { TaskInProgressError } from '../../../core/tasks/processed-tasks.js';
import { PurchaseEmailClassifier } from '../infrastructure/persistence/purchase-email-classifier.js';
import { listSubscriptionCharges } from '../infrastructure/providers/asaas/asaas-subscription-charges.js';
import { AsaasHttpClient } from '../infrastructure/providers/asaas/asaas-http.client.js';
import { getAsaasBaseUrl, selectAsaasApiKey } from '../infrastructure/providers/asaas/asaas.config.js';
/** Mesma composição usada antes no worker.ts; compartilhada pelo Worker BullMQ e pela rota interna. */
export function createPaymentWebhookProcessor(redis: Redis, repository = new PrismaPaymentWebhookRepository(env.ASAAS_ENV.toUpperCase())) {
  const emailOutboxCipher = env.EMAIL_ENABLED ? new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!) : null;
  const emailEnvironment = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION';
  const emailOutboxRepository = emailOutboxCipher ? new EmailOutboxRepository(emailOutboxCipher, undefined, emailEnvironment) : null;
  const sponsoredSeatEmailIntents = emailOutboxRepository && env.EMAIL_FROM && env.PUBLIC_FRONT_URL
    ? new SponsoredSeatEmailIntents(emailOutboxRepository, { from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL, environment: env.ASAAS_ENV.toUpperCase() })
    : undefined;
  const entitlementCache = new RedisEntitlementCache(redis, env.ASAAS_ENV);
  const purchaseEmailIntents = emailOutboxRepository
    ? new PurchaseEmailIntents({ outbox: emailOutboxRepository, from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL })
    : undefined;
  const paymentEvents = new PaymentEventRepository(sponsoredSeatEmailIntents, purchaseEmailIntents);
  const useCase = new ProcessPaymentWebhookUseCase(repository, new PaymentAccountRepository(), paymentEvents, async (studentId, reason) => {
    await entitlementCache.invalidateOrThrow(studentId);
    console.log('Snapshot de acesso invalidado após webhook', { event: 'access.snapshot_invalidated', studentId, reason });
  }, new CoursePurchaseWebhookHandler());
  return { useCase, repository, emailOutboxRepository };
}

export function createPaymentWebhookTaskHandler(
  useCase: Pick<ProcessPaymentWebhookUseCase, 'execute'>,
  repository?: Pick<PrismaPaymentWebhookRepository, 'isStillPending'>,
): TaskHandler<'payments-webhooks'> {
  return async ({ eventId }) => {
    const result = await useCase.execute(eventId);
    // Falhou há pouco (ou está em outra entrega): responder 503 para o Cloud Tasks tentar de novo, em vez de descartar.
    if (result.skipped && await repository?.isStillPending(eventId)) throw new TaskInProgressError();
    return result;
  };
}

/**
 * Classificação dos e-mails de pagamento, usada no envio pela outbox (fora do webhook). Consulta o Asaas com a chave da
 * plataforma (a mesma dos checkouts), com paginação limitada. Sem e-mail habilitado, retorna undefined.
 */
export function createPurchaseEmailClassifier(): PurchaseEmailClassifier | undefined {
  if (!env.EMAIL_ENABLED) return undefined;
  const apiKey = selectAsaasApiKey(env.ASAAS_ENV, { sandbox: env.ASAAS_API_KEY_SANDBOX, production: env.ASAAS_API_KEY });
  const intents = new PurchaseEmailIntents({ from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL });
  const client = apiKey ? new AsaasHttpClient({
    apiKey,
    baseUrl: getAsaasBaseUrl(env.ASAAS_ENV),
    environment: env.ASAAS_ENV,
    timeoutMs: env.ASAAS_HTTP_TIMEOUT_MS,
  }) : undefined;
  return new PurchaseEmailClassifier(async (subscriptionId) => {
    if (!client) throw new TransientEmailError('Asaas API key is not configured');
    return listSubscriptionCharges(client, subscriptionId);
  }, intents);
}
