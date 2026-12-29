import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { prisma } from '../../lib/prisma.js';
import { createPaymentWebhookProcessor, createPaymentWebhookTaskHandler } from '../../modules/payments/jobs/payment-webhook.processor.js';
import { internalTaskRoutes } from './internal-task-routes.js';
import { documentStaleMsFromEnv, reconcileStaleDocuments } from './document-reconciler.js';
import { PrismaProcessedTaskStore } from './processed-tasks.js';
import { PermanentTaskError, TASK_QUEUE_RETRY_POLICY, type TaskHandler, type TaskHandlers, type QueueName } from './task-queue.js';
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
    'video-processing': lazy(async () => {
      const [{ createVideoProcessingHandler }, { createCloudRunJobRunnerFromEnv }] = await Promise.all([import('../../modules/video-courses/job/video-dispatch.js'), import('../../modules/video-courses/job/cloud-run-job-runner.js')]);
      return createVideoProcessingHandler({ db: prisma as never, runner: createCloudRunJobRunnerFromEnv(), jobTimeoutSeconds: Number(process.env.VIDEO_PROCESSOR_JOB_TIMEOUT_SECONDS) || undefined });
    }),
    'document-stage-check': lazy(async () => {
      const [{ DocumentProcessingStageWatchdog }, { createDocumentStageCheckHandler, scheduleDocumentStageCheck }, repository] = await Promise.all([
        import('../../worker/services/document-processing-stage-watchdog.service.js'), import('../../worker/services/document-stage-check.service.js'), import('../../repositories/document-processing-job.repository.js'),
      ]);
      const watchdog = new DocumentProcessingStageWatchdog({
        listProcessingJobs: repository.listProcessingJobsForStageWatchdog,
        claimStallEvent: repository.claimDocumentProcessingStallEvent,
        emit: (event) => console.warn('Etapa de processamento sem evento terminal', event),
      });
      const handle = createDocumentStageCheckHandler({ findJob: repository.findDocumentProcessingJobForStageCheck as never, watchdog, reschedule: (input) => scheduleDocumentStageCheck(input) });
      return async (payload) => handle(payload);
    }),
    'document-reading-copy': lazy(async () => {
      const { createDocumentReadingCopyHandler } = await import('../../modules/documents/large-upload/reading-copy.runtime.js');
      return createDocumentReadingCopyHandler();
    }),
    'email-outbox': lazy(async () => {
      const [{ env }, { EmailOutboxCipher }, { EmailOutboxProcessor, PrismaEmailOutboxStore }, { ResendEmailProvider }, { createEmailOutboxTaskHandler }, { createPurchaseEmailClassifier }] = await Promise.all([
        import('../../config/env.js'), import('../../modules/email/outbox-crypto.js'), import('../../modules/email/outbox.processor.js'),
        import('../../modules/email/resend-email.provider.js'), import('../../modules/email/email-outbox-task.js'), import('../../modules/payments/jobs/payment-webhook.processor.js'),
      ]);
      if (!env.EMAIL_ENABLED) throw new PermanentTaskError('EMAIL_ENABLED=false', 'email_disabled');
      const environment = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION';
      const processor = new EmailOutboxProcessor(new PrismaEmailOutboxStore(environment), new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!), new ResendEmailProvider(env.RESEND_API_KEY!), {
        sandboxAllowedRecipients: env.ASAAS_ENV === 'sandbox' ? env.EMAIL_SANDBOX_ALLOWED_RECIPIENTS.split(',').map((email) => email.trim()).filter(Boolean) : undefined, prepare: createPurchaseEmailClassifier()?.classify,
      });
      return createEmailOutboxTaskHandler({
        process: (id) => processor.process(id),
        findSchedule: (id) => prisma.emailOutboxMessage.findFirst({ where: { id, environment }, select: { status: true, attempts: true, nextAttemptAt: true } }),
      });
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
    handlers: { ...createDefaultQueueHandlers(), 'payments-webhooks': createPaymentWebhookTaskHandler(payments.useCase, payments.repository), ...extraHandlers },
    invokerServiceAccount,
    baseUrl,
    audience: source.CLOUD_TASKS_AUDIENCE?.trim() || undefined,
    store: new PrismaProcessedTaskStore(prisma),
    reconcileDocuments: async () => {
      const result = await reconcileStaleDocuments(prisma, { staleMs: documentStaleMsFromEnv(source) });
      const { reconcileStaleVideos, alertStuckQueuedVideos } = await import('../../modules/video-courses/job/video-reconciler.js');
      const { videoPollingWorkerEnabled } = await import('../../modules/video-courses/services/video-worker-mode.js');
      // Antes de reconciliar: no modo cloudtasks os QUEUED > 1 h viram FAILED logo abaixo e o alerta não os veria depois.
      await alertStuckQueuedVideos(prisma as never).catch((error) => console.error(JSON.stringify({ level: 'error', event: 'video_job.queued_alert_failed', error: error instanceof Error ? error.message : String(error) })));
      const videos = await reconcileStaleVideos(prisma as never, {
        staleMinutes: Number(source.VIDEO_RECONCILE_STALE_MINUTES) || undefined,
        queuedMinutes: Number(source.VIDEO_RECONCILE_QUEUED_MINUTES) || undefined,
        includeQueued: !videoPollingWorkerEnabled(source),
      });
      if (videos.videos.length) console.warn(JSON.stringify({ level: 'warn', event: 'video_job.reconciled_stale', videos: videos.videos }));
      return result;
    },
    maxAttempts: Object.fromEntries(Object.entries(TASK_QUEUE_RETRY_POLICY).map(([queue, policy]) => [queue, policy.maxAttempts])) as Record<QueueName, number>,
  });
  return true;
}
