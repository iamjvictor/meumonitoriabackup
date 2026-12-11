import { createDocumentHandler, createQuestionBankHandler, createWeeklySimulationHandler } from './core/tasks/handlers/handlers.js';
import { Redis } from 'ioredis';
import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { markDocumentFailed } from './repositories/document-worker.repository.js';
import { createPrismaDocumentEntityFence, DocumentWorkerService } from './worker/services/document-worker.service.js';
import { startDailyChallengeScheduler } from './modules/daily_challgens/services/daily-challenge-scheduler.service.js';
import { WeeklySimulationWorkerService } from './modules/weekly-simulations/services/weekly-simulation-worker.service.js';
import { closePaymentWebhookQueue, getPaymentWebhookQueueConnection } from './modules/payments/jobs/payment-webhook.queue.js';
import { createPaymentWebhookProcessor, createPaymentWebhookTaskHandler } from './modules/payments/jobs/payment-webhook.processor.js';
import { PrismaPaymentWebhookRepository } from './modules/payments/infrastructure/persistence/prisma-webhook.repository.js';
import { PaymentWebhookRecoveryJob } from './modules/payments/jobs/payment-recovery.job.js';
import { PaymentAccountRepository } from './modules/payments/infrastructure/persistence/payment-account.repository.js';
import { startWorkerHeartbeat, workerHeartbeatRequired } from './health/worker-health.js';
import { loadQuestionGenerationEnumState } from './worker/services/worker-database-bootstrap.js';
import { startQueueConsumers, type WorkerConstructor } from './worker/queue-consumers.js';
import { QuestionBankMaterializationWorkerService } from './modules/question-bank/services/question-bank-materialization-worker.service.js';
import { QuestionBankMaterializationRecoveryService } from './modules/question-bank/services/question-bank-materialization-recovery.service.js';
import { claimDocumentProcessingStallEvent, listProcessingJobsForStageWatchdog } from './repositories/document-processing-job.repository.js';
import { DocumentProcessingStageWatchdog, startDocumentStageWatchdogPolling } from './worker/services/document-processing-stage-watchdog.service.js';
import { createPaymentAccountModule } from './modules/payments/payments-account.module.js';
import { ChatImageCleanupService } from './modules/chat/services/chat-image-cleanup.service.js';
import { EmailOutboxCipher } from './modules/email/outbox-crypto.js';
import { EmailOutboxRepository } from './modules/email/outbox.repository.js';
import { EmailOutboxProcessor, PrismaEmailOutboxStore } from './modules/email/outbox.processor.js';
import { createPurchaseEmailClassifier } from './modules/payments/jobs/payment-webhook.processor.js';
import { ResendEmailProvider } from './modules/email/resend-email.provider.js';
import { scheduledMode, startScheduledInterval } from './core/scheduled/scheduled-mode.js';

const questionGenerationEnumState = await loadQuestionGenerationEnumState(() => prisma.$queryRaw<Array<{ hasCorrection: boolean; hasNormalization: boolean }>>`
  SELECT EXISTS (
    SELECT 1
    FROM pg_enum enum_value
    JOIN pg_type enum_type ON enum_type.oid = enum_value.enumtypid
    WHERE enum_type.typname = 'QuestionAiGenerationType'
      AND enum_value.enumlabel = 'CORRECTION'
  ) AS "hasCorrection",
  EXISTS (
    SELECT 1
    FROM pg_enum enum_value
    JOIN pg_type enum_type ON enum_type.oid = enum_value.enumtypid
    WHERE enum_type.typname = 'QuestionAiGenerationType'
      AND enum_value.enumlabel = 'NORMALIZATION'
  ) AS "hasNormalization"
`);

if (!questionGenerationEnumState?.hasCorrection || !questionGenerationEnumState.hasNormalization) {
  throw new Error('Migration obrigatoria ausente: QuestionAiGenerationType.CORRECTION/NORMALIZATION. Execute npx prisma migrate deploy antes de iniciar o worker.');
}

const redisConnection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const stopWorkerHeartbeat = workerHeartbeatRequired() ? startWorkerHeartbeat(redisConnection, env.ASAAS_ENV) : () => undefined;
const workerService = new DocumentWorkerService(undefined, undefined, undefined, undefined, undefined, undefined, { entityFence: createPrismaDocumentEntityFence(prisma) });
const chatImageCleanup = new ChatImageCleanupService();
const cleanExpiredChatImages = () => {
  void chatImageCleanup.deleteExpired().catch((error) => console.error('Falha na limpeza de imagens temporárias do chat', {
    event: 'chat.image_attachments_cleanup_failed', errorType: error instanceof Error ? error.name : 'UnknownError',
  }));
};
const chatImageCleanupTimer = startScheduledInterval('chat-images-cleanup', async () => cleanExpiredChatImages(), 60 * 60 * 1000);
const documentStageWatchdog = new DocumentProcessingStageWatchdog({
  listProcessingJobs: listProcessingJobsForStageWatchdog,
  claimStallEvent: claimDocumentProcessingStallEvent,
  emit: (event) => console.warn('Etapa de processamento sem evento terminal', event),
});
// Com TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK=cloudtasks a verificação é por tarefa (POST /internal/tasks/document-stage-check): sem setInterval.
const documentStageWatchdogTimer = startDocumentStageWatchdogPolling(documentStageWatchdog);
const dailyChallengeScheduler = scheduledMode('daily-challenge') === 'http' ? null : startDailyChallengeScheduler();
const weeklySimulationWorkerService = new WeeklySimulationWorkerService();
const paymentWebhookRepository = new PrismaPaymentWebhookRepository(env.ASAAS_ENV.toUpperCase());
const paymentWebhookRecovery = new PaymentWebhookRecoveryJob(paymentWebhookRepository);
const paymentAccountRepository = new PaymentAccountRepository();
const emailOutboxCipher = env.EMAIL_ENABLED ? new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!) : null;
const emailEnvironment = env.ASAAS_ENV.toUpperCase() as 'SANDBOX' | 'PRODUCTION';
const emailOutboxRepository = emailOutboxCipher ? new EmailOutboxRepository(emailOutboxCipher, undefined, emailEnvironment) : null;
const processPaymentWebhookWithAccounts = createPaymentWebhookProcessor(redisConnection, paymentWebhookRepository).useCase;
const handlePaymentWebhookTask = createPaymentWebhookTaskHandler(processPaymentWebhookWithAccounts);
const paymentAccountWebhookSyncRecovery = createPaymentAccountModule().syncAccountWebhook;
const recoverPaymentAccountWebhooks = () => {
  void paymentAccountRepository.markStaleSubaccountCreations(undefined, undefined, env.ASAAS_ENV.toUpperCase()).catch((error) => {
    console.error('Falha ao verificar criações de subconta incompletas', {
      event: 'payments.asaas_subaccount_creation_recovery_failed',
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
  });
  void paymentAccountWebhookSyncRecovery.recoverPending(env.ASAAS_ENV.toUpperCase()).catch((error) => {
    console.error('Falha ao consultar sincronizações pendentes de webhook das subcontas', {
      event: 'payments.asaas_subaccount_webhook_sync_recovery_failed',
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
  });
};
const paymentAccountWebhookSyncTimer = startScheduledInterval('payment-account-webhooks-sync', async () => recoverPaymentAccountWebhooks(), 60_000);
const questionBankMaterializationWorkerService = new QuestionBankMaterializationWorkerService();
const questionBankMaterializationRecovery = new QuestionBankMaterializationRecoveryService();
const recoverQuestionBankMaterializations = () => {
  void questionBankMaterializationRecovery.recover().catch((error) => {
    console.error('Falha ao consultar materializações pendentes', {
      event: 'question_bank.materialization_recovery_failed',
      error: error instanceof Error ? error.message : String(error),
    });
  });
};
const recoverPaymentWebhooks = () => {
  void paymentWebhookRecovery.run().catch((error) => {
    console.error('Falha ao consultar webhooks pendentes de recuperação', {
      event: 'payments.webhook_recovery_job_failed',
      errorType: error instanceof Error ? error.name : 'UnknownError',
    });
  });
};
const paymentWebhookRecoveryTimer = startScheduledInterval('payment-webhooks-recovery', async () => recoverPaymentWebhooks(), 60_000);
const questionBankMaterializationRecoveryTimer = startScheduledInterval('question-bank-recovery', async () => recoverQuestionBankMaterializations(), 30_000);

const emailOutboxProcessor = env.EMAIL_ENABLED ? new EmailOutboxProcessor(new PrismaEmailOutboxStore(emailEnvironment), new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!), new ResendEmailProvider(env.RESEND_API_KEY!), { prepare: createPurchaseEmailClassifier()?.classify, sandboxAllowedRecipients: env.ASAAS_ENV === 'sandbox' ? env.EMAIL_SANDBOX_ALLOWED_RECIPIENTS.split(',').map((email) => email.trim()).filter(Boolean) : undefined }) : null;
let emailPollRunning = false;
const recoverEmailOutbox = async () => {
  if (!emailOutboxRepository || !emailOutboxProcessor || emailPollRunning) return;
  emailPollRunning = true;
  try {
    const messages = await emailOutboxRepository.listPending(10);
    for (const message of messages) await emailOutboxProcessor.process(message.id);
  } catch (error) {
    console.error('Falha ao processar outbox de e-mail', { event: 'email.outbox_poll_failed', errorType: error instanceof Error ? error.name : 'UnknownError' });
  } finally { emailPollRunning = false; }
};
const emailOutboxTimer = emailOutboxProcessor ? startScheduledInterval('email-outbox', recoverEmailOutbox, 5_000) : null;

const documentHandler = createDocumentHandler(workerService, markDocumentFailed);
const weeklySimulationHandler = createWeeklySimulationHandler(weeklySimulationWorkerService);
const questionBankHandler = createQuestionBankHandler(questionBankMaterializationWorkerService);

// Só filas com TASK_QUEUE_DRIVER_<FILA>=bullmq ganham consumidor; em cloudtasks, nenhum Worker nem conexão de fila.
const queueConsumers = await startQueueConsumers({
  Worker: (await import('bullmq')).Worker as unknown as WorkerConstructor,
  handlers: {
    document: (data, ctx) => documentHandler(data, ctx),
    weeklySimulation: (data, ctx) => weeklySimulationHandler(data, ctx),
    paymentWebhook: (data, ctx) => handlePaymentWebhookTask(data, ctx),
    questionBank: (data, ctx) => questionBankHandler(data, ctx),
  },
  connectionFor: async (queue) => {
    if (queue === 'payments-webhooks') return getPaymentWebhookQueueConnection();
    if (queue === 'monitor-question-bank-materialization') return (await import('./queues/question-bank-materialization.queue.js')).questionBankMaterializationQueueConnection;
    return redisConnection;
  },
  environment: env.ASAAS_ENV,
  closeExtra: async (queue) => {
    if (queue === 'monitor-question-bank-materialization') await (await import('./queues/question-bank-materialization.queue.js')).closeQuestionBankMaterializationQueue();
    if (queue === 'payments-webhooks') await closePaymentWebhookQueue();
  },
});

const shutdown = async (signal: string) => {
  console.log('Encerramento do worker solicitado', { event: 'monitor.document_worker_shutdown', signal });
  stopWorkerHeartbeat();
  dailyChallengeScheduler?.stop();
  if (paymentWebhookRecoveryTimer) clearInterval(paymentWebhookRecoveryTimer);
  if (paymentAccountWebhookSyncTimer) clearInterval(paymentAccountWebhookSyncTimer);
  if (questionBankMaterializationRecoveryTimer) clearInterval(questionBankMaterializationRecoveryTimer);
  if (emailOutboxTimer) clearInterval(emailOutboxTimer);
  while (emailPollRunning) await new Promise((resolve) => setTimeout(resolve, 50));
  if (documentStageWatchdogTimer) clearInterval(documentStageWatchdogTimer);
  if (chatImageCleanupTimer) clearInterval(chatImageCleanupTimer);
  await queueConsumers.close();
  await redisConnection.quit();
  await prisma.$disconnect();
  process.exit(0);
};

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
