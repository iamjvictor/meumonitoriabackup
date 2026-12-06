import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { prisma } from '../../lib/prisma.js';
import { createPaymentWebhookProcessor, createPaymentWebhookTaskHandler } from '../../modules/payments/jobs/payment-webhook.processor.js';
import { internalTaskRoutes } from './internal-task-routes.js';
import { documentStaleMsFromEnv, reconcileStaleDocuments } from './document-reconciler.js';
import { PrismaProcessedTaskStore } from './processed-tasks.js';
import { TASK_QUEUE_RETRY_POLICY, type TaskHandler, type TaskHandlers, type QueueName } from './task-queue.js';
import { createDocumentHandler, createQuestionBankHandler, createWeeklySimulationHandler } from './handlers/handlers.js';

/** Instancia o service só na primeira entrega (evita custo de inicialização no cold start da API). */
function lazy<Q extends QueueName>(build: () => Promise<TaskHandler<Q>>): TaskHandler<Q> {
  let handler: Promise<TaskHandler<Q>> | undefined;
  return async (payload, context) => (await (handler ??= build()))(payload, context);
}

export function createDefaultQueueHandlers(): TaskHandlers {
  return {
    'monitor-documents': lazy(async () => {
      const [{ DocumentWorkerService, createPrismaDocumentEntityFence }, { markDocumentFailed }] = await Promise.all([import('../../worker/services/document-worker.service.js'), import('../../repositories/document-worker.repository.js')]);
      return createDocumentHandler(new DocumentWorkerService(undefined, undefined, undefined, undefined, undefined, undefined, { entityFence: createPrismaDocumentEntityFence(prisma) }), markDocumentFailed);
    }),
    'monitor-question-bank-materialization': lazy(async () => {
      const { QuestionBankMaterializationWorkerService } = await import('../../modules/question-bank/services/question-bank-materialization-worker.service.js');
      return createQuestionBankHandler(new QuestionBankMaterializationWorkerService());
    }),
    'monitor-weekly-simulations': lazy(async () => {
      const { WeeklySimulationWorkerService } = await import('../../modules/weekly-simulations/services/weekly-simulation-worker.service.js');
      return createWeeklySimulationHandler(new WeeklySimulationWorkerService());
    }),
  };
}

/** Registra POST /internal/tasks/* somente quando CLOUD_TASKS_INVOKER_SA e INTERNAL_TASKS_BASE_URL estão definidos. */
export async function registerInternalTasks(app: FastifyInstance, redis: Redis, extraHandlers: TaskHandlers = {}, source: NodeJS.ProcessEnv = process.env) {
  const invokerServiceAccount = source.CLOUD_TASKS_INVOKER_SA?.trim();
  const baseUrl = source.INTERNAL_TASKS_BASE_URL?.trim();
  if (!invokerServiceAccount || !baseUrl) return false;
  const payments = createPaymentWebhookProcessor(redis);
  await app.register(internalTaskRoutes, {
    handlers: { ...createDefaultQueueHandlers(), 'payments-webhooks': createPaymentWebhookTaskHandler(payments.useCase), ...extraHandlers },
    invokerServiceAccount,
    baseUrl,
    audience: source.CLOUD_TASKS_AUDIENCE?.trim() || undefined,
    store: new PrismaProcessedTaskStore(prisma),
    reconcileDocuments: () => reconcileStaleDocuments(prisma, { staleMs: documentStaleMsFromEnv(source) }),
    maxAttempts: Object.fromEntries(Object.entries(TASK_QUEUE_RETRY_POLICY).map(([queue, policy]) => [queue, policy.maxAttempts])) as Record<QueueName, number>,
  });
  return true;
}
