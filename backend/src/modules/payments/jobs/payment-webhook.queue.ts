import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../../../config/env.js';
import { bullMqPrefix } from '../../../core/redis-environment.js';
import { getTaskQueue, registerBullMqQueue } from '../../../core/tasks/index.js';

export const PAYMENT_WEBHOOK_QUEUE_NAME = 'payments-webhooks';
export type PaymentWebhookJob = { eventId: string };

export const PAYMENT_WEBHOOK_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 5000 },
  removeOnComplete: { count: 1000, age: 3600 },
  removeOnFail: { count: 5000, age: 604800 },
};

let connection: Redis | undefined;
let queue: Queue<PaymentWebhookJob> | undefined;

/** Conexão Redis criada sob demanda: com driver cloudtasks a API não abre conexão BullMQ. */
export function getPaymentWebhookQueueConnection() {
  connection ??= new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  return connection;
}

function getPaymentWebhookQueue() {
  queue ??= new Queue<PaymentWebhookJob>(PAYMENT_WEBHOOK_QUEUE_NAME, { connection: getPaymentWebhookQueueConnection(), prefix: bullMqPrefix(env.ASAAS_ENV), defaultJobOptions: PAYMENT_WEBHOOK_JOB_OPTIONS });
  return queue;
}

registerBullMqQueue('payments-webhooks', () => ({ queue: getPaymentWebhookQueue(), jobName: 'process-payment-webhook' }));

/** Evento Asaas: chave = ID do evento. Recuperação: chave por janela de 1 min (dedupe no Cloud Tasks; a reivindicação do evento evita efeito duplo). */
export function paymentWebhookIdempotencyKey(eventId: string, options: { recovery?: boolean; now?: number } = {}) {
  return options.recovery ? `${eventId}:recovery:${Math.floor((options.now ?? Date.now()) / 60_000)}` : eventId;
}

export async function enqueuePaymentWebhook(eventId: string, options: { recovery?: boolean } = {}) {
  const idempotencyKey = paymentWebhookIdempotencyKey(eventId, options);
  console.log('Adicionando webhook Asaas à fila', { event: 'payments.webhook_queue_add_started', queue: PAYMENT_WEBHOOK_QUEUE_NAME, eventId, idempotencyKey, recovery: Boolean(options.recovery) });
  await getTaskQueue().enqueue('payments-webhooks', { eventId }, { idempotencyKey });
  console.log('Webhook Asaas adicionado à fila', { event: 'payments.webhook_queue_add_completed', queue: PAYMENT_WEBHOOK_QUEUE_NAME, eventId, idempotencyKey, recovery: Boolean(options.recovery) });
}

export async function closePaymentWebhookQueue() {
  await queue?.close();
  await connection?.quit();
}
