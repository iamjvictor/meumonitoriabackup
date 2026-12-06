import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { prisma } from '../../lib/prisma.js';
import { createPaymentWebhookProcessor, createPaymentWebhookTaskHandler } from '../../modules/payments/jobs/payment-webhook.processor.js';
import { internalTaskRoutes } from './internal-task-routes.js';
import { PrismaProcessedTaskStore } from './processed-tasks.js';
import type { TaskHandlers } from './task-queue.js';

/** Registra POST /internal/tasks/* somente quando CLOUD_TASKS_INVOKER_SA e INTERNAL_TASKS_BASE_URL estão definidos. */
export async function registerInternalTasks(app: FastifyInstance, redis: Redis, extraHandlers: TaskHandlers = {}, source: NodeJS.ProcessEnv = process.env) {
  const invokerServiceAccount = source.CLOUD_TASKS_INVOKER_SA?.trim();
  const baseUrl = source.INTERNAL_TASKS_BASE_URL?.trim();
  if (!invokerServiceAccount || !baseUrl) return false;
  const payments = createPaymentWebhookProcessor(redis);
  await app.register(internalTaskRoutes, {
    handlers: { 'payments-webhooks': createPaymentWebhookTaskHandler(payments.useCase), ...extraHandlers },
    invokerServiceAccount,
    baseUrl,
    audience: source.CLOUD_TASKS_AUDIENCE?.trim() || undefined,
    store: new PrismaProcessedTaskStore(prisma),
    maxAttempts: { 'payments-webhooks': 10, 'monitor-documents': 5, 'monitor-question-bank-materialization': 5, 'monitor-weekly-simulations': 5 },
  });
  return true;
}
