/**
 * Registro das rotas agendadas (POST /internal/scheduled/*) na API, com as dependências reais.
 * Ativo só com CLOUD_TASKS_INVOKER_SA e INTERNAL_TASKS_BASE_URL (mesma conta/audience das tarefas internas).
 * Os serviços são criados sob demanda na primeira chamada de cada rotina (cold start barato).
 */
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { databasePoolConfigSchema, buildDatabasePoolOptions } from '../../config/db-pool-config.js';
import { scheduledRoutes, type ScheduledName, type ScheduledSummary } from './scheduled-routes.js';
import { ScheduledLeaseStore } from './scheduled-lease.js';

type JobInput = { signal: AbortSignal; deadlineAt: number; batchSize: number };
type Job = (input: JobInput) => Promise<ScheduledSummary>;

export const SCHEDULED_DEADLINE_MS = 20_000;
/** PENDING mais antigo que isto é pego pela rede de segurança quando TASK_QUEUE_DRIVER_EMAIL_OUTBOX=cloudtasks. */
export const EMAIL_SAFETY_NET_PENDING_AGE_MS = 2 * 60_000;
export const SCHEDULED_BATCH_SIZE: Record<ScheduledName, number> = {
  'email-outbox': 10, 'payment-webhooks-recovery': 100, 'payment-account-webhooks-sync': 20,
  'question-bank-recovery': 50, 'chat-images-cleanup': 100, 'daily-challenge': 1,
};

export class ScheduledJobUnavailableError extends Error {
  constructor(name: string) { super(`Rotina agendada indisponível: ${name}`); this.name = 'ScheduledJobUnavailableError'; }
}

export function createScheduledJobFactories(store: ScheduledLeaseStore): Partial<Record<ScheduledName, () => Promise<Job>>> {
  return {
    'email-outbox': async () => {
      const { env } = await import('../../config/env.js');
      if (!env.EMAIL_ENABLED) return async () => ({ processed: 0, skipped: 0, failed: 0 });
      const [{ createEmailOutboxJob }, { EmailOutboxCipher }, { EmailOutboxRepository }, { EmailOutboxProcessor, PrismaEmailOutboxStore }, { ResendEmailProvider }, { createPurchaseEmailClassifier }] = await Promise.all([
        import('./jobs/email-outbox.job.js'), import('../../modules/email/outbox-crypto.js'), import('../../modules/email/outbox.repository.js'),
        import('../../modules/email/outbox.processor.js'), import('../../modules/email/resend-email.provider.js'), import('../../modules/payments/jobs/payment-webhook.processor.js'),
      ]);
      const environment = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION';
      const cipher = new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!);
      const repository = new EmailOutboxRepository(cipher, undefined, environment);
      const processor = new EmailOutboxProcessor(new PrismaEmailOutboxStore(environment), cipher, new ResendEmailProvider(env.RESEND_API_KEY!), {
        sandboxAllowedRecipients: env.ASAAS_ENV === 'sandbox' ? env.EMAIL_SANDBOX_ALLOWED_RECIPIENTS.split(',').map((email) => email.trim()).filter(Boolean) : undefined, prepare: createPurchaseEmailClassifier()?.classify,
      });
      const { resolveTaskQueueDriver } = await import('../tasks/task-queue.js');
      // Com Cloud Tasks o Scheduler é só rede de segurança: PENDING recente fica para a tarefa disparada após o commit.
      const minPendingAgeMs = resolveTaskQueueDriver('email-outbox') === 'cloudtasks' ? EMAIL_SAFETY_NET_PENDING_AGE_MS : 0;
      let reconcile;
      if (env.EMAIL_RECONCILE_SINCE) {
        const [{ createPurchaseEmailReconciler }, { PaymentEventRepository }, { PurchaseEmailIntents }] = await Promise.all([
          import('../../modules/payments/infrastructure/persistence/purchase-email-reconciler.js'),
          import('../../modules/payments/infrastructure/persistence/payment-event.repository.js'),
          import('../../modules/payments/infrastructure/persistence/purchase-email-intents.js'),
        ]);
        const intents = new PurchaseEmailIntents({ outbox: repository, from: env.EMAIL_FROM, frontBaseUrl: env.PUBLIC_FRONT_URL });
        reconcile = createPurchaseEmailReconciler(
          { enabled: env.EMAIL_ENABLED, since: new Date(env.EMAIL_RECONCILE_SINCE), environment },
          new PaymentEventRepository(undefined, intents),
        );
      }
      return createEmailOutboxJob({ store, reconcile, listPending: (limit) => repository.listPending(limit, { minPendingAgeMs }), process: (id) => processor.process(id) as never });
    },
    'chat-images-cleanup': async () => {
      const [{ createChatImagesCleanupJob }, { ChatImageCleanupService }] = await Promise.all([import('./jobs/chat-images-cleanup.job.js'), import('../../modules/chat/services/chat-image-cleanup.service.js')]);
      const service = new ChatImageCleanupService();
      return createChatImagesCleanupJob({ store, deleteExpired: (now, limit) => service.deleteExpired(now, limit), listExpired: (now, limit) => service.listExpired(now, limit), deleteItem: (item) => service.deleteItem(item) as never }) as Job;
    },
    'payment-webhooks-recovery': async () => {
      const { env } = await import('../../config/env.js');
      const [{ createPaymentWebhooksRecoveryJob }, { PrismaPaymentWebhookRepository }, { enqueuePaymentWebhook }] = await Promise.all([
        import('./jobs/payment-webhooks-recovery.job.js'), import('../../modules/payments/infrastructure/persistence/prisma-webhook.repository.js'), import('../../modules/payments/jobs/payment-webhook.queue.js'),
      ]);
      const repository = new PrismaPaymentWebhookRepository(env.ASAAS_ENV.toUpperCase());
      return createPaymentWebhooksRecoveryJob({ store, leaseScope: env.ASAAS_ENV, markExhausted: (limit) => repository.markExhaustedForAttention(limit as never), listRecoverable: (limit) => repository.findRecoverable(limit), enqueue: (id) => enqueuePaymentWebhook(id, { recovery: true }) }) as Job;
    },
    'payment-account-webhooks-sync': async () => {
      const { env } = await import('../../config/env.js');
      const [{ createPaymentAccountSyncJob }, { createPaymentAccountModule }] = await Promise.all([import('./jobs/payment-account-webhooks-sync.job.js'), import('../../modules/payments/payments-account.module.js')]);
      const module = createPaymentAccountModule();
      const environment = env.ASAAS_ENV.toUpperCase();
      return createPaymentAccountSyncJob({
        store,
        leaseScope: environment,
        markStale: (limit) => module.repository.markStaleSubaccountCreations(undefined, limit as number, environment) as never,
        listPending: (limit) => module.repository.findPendingWebhookSync(environment, limit) as never,
        sync: (accountId) => module.syncAccountWebhook.execute(accountId, environment),
      }) as Job;
    },
    'question-bank-recovery': async () => {
      const [{ createQuestionBankRecoveryJob }, { MonitorRepository }, { getTaskQueue }, { enqueueQuestionBank }] = await Promise.all([
        import('./jobs/question-bank-recovery.job.js'), import('../../repositories/monitor.repository.js'), import('../tasks/index.js'), import('../tasks/producer.js'),
        import('../tasks/register-queues.js'),
      ]);
      const repository = new MonitorRepository();
      return createQuestionBankRecoveryJob({
        store,
        listRecoverable: (limit) => repository.findRecoverableQuestionBankMaterializationRuns(limit),
        enqueue: (runId, generation) => enqueueQuestionBank(getTaskQueue(), runId, generation),
      }) as Job;
    },
    'daily-challenge': async () => {
      const [{ createDailyChallengeJob }, { DailyChallengeGenerationService }] = await Promise.all([
        import('./jobs/daily-challenge.job.js'), import('../../modules/daily_challgens/services/daily-challenge-generation.service.js'),
      ]);
      const service = new DailyChallengeGenerationService();
      return createDailyChallengeJob({ store, generate: (now, options) => service.generateForDate(now, options as never) as never }) as Job;
    },
  };
}

export async function registerScheduledRoutes(app: FastifyInstance, source: NodeJS.ProcessEnv = process.env, deps: { pool?: pg.Pool; factories?: Partial<Record<ScheduledName, () => Promise<Job>>>; verify?: Parameters<typeof scheduledRoutes>[1]['verify'] } = {}) {
  const invokerServiceAccount = source.CLOUD_TASKS_INVOKER_SA?.trim();
  const baseUrl = source.INTERNAL_TASKS_BASE_URL?.trim();
  if (!invokerServiceAccount || !baseUrl) {
    // Rotina em modo http com o timer do worker desligado e sem rota na API = rotina parada em silêncio. Falha na subida.
    const httpJobs = (Object.keys(SCHEDULED_BATCH_SIZE) as ScheduledName[]).filter((name) => source[`SCHEDULED_${name.replaceAll('-', '_').toUpperCase()}_MODE`]?.trim() === 'http');
    if (httpJobs.length) throw new Error(`Rotinas em modo http sem rotas agendadas (defina CLOUD_TASKS_INVOKER_SA e INTERNAL_TASKS_BASE_URL): ${httpJobs.join(', ')}`);
    return false;
  }
  let pool = deps.pool;
  const store = new ScheduledLeaseStore(new Proxy({} as pg.Pool, {
    get: (_target, key) => {
      if (!pool) {
        const databaseUrl = source.DATABASE_URL;
        if (!databaseUrl) throw new Error('DATABASE_URL não está configurada.');
        const poolConfig = databasePoolConfigSchema.parse(source);
        pool = new pg.Pool(buildDatabasePoolOptions(databaseUrl, poolConfig, 3));
      }
      const value = (pool as unknown as Record<PropertyKey, unknown>)[key];
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(pool) : value;
    },
  }));
  const factories = deps.factories ?? createScheduledJobFactories(store);
  const jobs = new Map<ScheduledName, Promise<Job>>();
  await app.register(scheduledRoutes, {
    baseUrl, invokerServiceAccount, audience: source.CLOUD_TASKS_AUDIENCE?.trim() || undefined, verify: deps.verify,
    run: async (name) => {
      const factory = factories[name];
      if (!factory) throw new ScheduledJobUnavailableError(name);
      let job = jobs.get(name);
      if (!job) { job = factory(); jobs.set(name, job); job.catch(() => jobs.delete(name)); }
      return (await job)({ signal: new AbortController().signal, deadlineAt: Date.now() + SCHEDULED_DEADLINE_MS, batchSize: SCHEDULED_BATCH_SIZE[name] });
    },
  });
  return true;
}
