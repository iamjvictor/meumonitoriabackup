import { Worker } from 'bullmq';
import { createDocumentHandler, createQuestionBankHandler, createWeeklySimulationHandler } from './core/tasks/handlers/handlers.js';
import { Redis } from 'ioredis';
import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { DOCUMENT_QUEUE_NAME, type DocumentJob } from './queues/document.queue.js';
import { markDocumentFailed } from './repositories/document-worker.repository.js';
import { createPrismaDocumentEntityFence, DocumentWorkerService } from './worker/services/document-worker.service.js';
import { startDailyChallengeScheduler } from './modules/daily_challgens/services/daily-challenge-scheduler.service.js';
import { WEEKLY_SIMULATION_QUEUE_NAME, type WeeklySimulationJob } from './queues/weekly-simulation.queue.js';
import { WeeklySimulationWorkerService } from './modules/weekly-simulations/services/weekly-simulation-worker.service.js';
import { PAYMENT_WEBHOOK_QUEUE_NAME, getPaymentWebhookQueueConnection, type PaymentWebhookJob } from './modules/payments/jobs/payment-webhook.queue.js';
import { createPaymentWebhookProcessor, createPaymentWebhookTaskHandler } from './modules/payments/jobs/payment-webhook.processor.js';
import { PrismaPaymentWebhookRepository } from './modules/payments/infrastructure/persistence/prisma-webhook.repository.js';
import { PaymentWebhookRecoveryJob } from './modules/payments/jobs/payment-recovery.job.js';
import { PaymentAccountRepository } from './modules/payments/infrastructure/persistence/payment-account.repository.js';
import { startWorkerHeartbeat } from './health/worker-health.js';
import { loadQuestionGenerationEnumState } from './worker/services/worker-database-bootstrap.js';
import { createQueueWorkerOptions } from './worker/worker-options.js';
import { QUESTION_BANK_MATERIALIZATION_QUEUE_NAME, questionBankMaterializationQueueConnection, type QuestionBankMaterializationJob, closeQuestionBankMaterializationQueue } from './queues/question-bank-materialization.queue.js';
import { QuestionBankMaterializationWorkerService } from './modules/question-bank/services/question-bank-materialization-worker.service.js';
import { QuestionBankMaterializationRecoveryService } from './modules/question-bank/services/question-bank-materialization-recovery.service.js';
import { claimDocumentProcessingStallEvent, listProcessingJobsForStageWatchdog } from './repositories/document-processing-job.repository.js';
import { DocumentProcessingStageWatchdog } from './worker/services/document-processing-stage-watchdog.service.js';
import { createPaymentAccountModule } from './modules/payments/payments-account.module.js';
import { ChatImageCleanupService } from './modules/chat/services/chat-image-cleanup.service.js';
import { EmailOutboxCipher } from './modules/email/outbox-crypto.js';
import { EmailOutboxRepository } from './modules/email/outbox.repository.js';
import { EmailOutboxProcessor, PrismaEmailOutboxStore } from './modules/email/outbox.processor.js';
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
const stopWorkerHeartbeat = startWorkerHeartbeat(redisConnection);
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
const documentStageWatchdogTimer = setInterval(() => {
  void documentStageWatchdog.scan().catch((error) => console.error('Falha no watchdog de etapas de documentos', {
    event: 'document_stage.watchdog_failed', error: error instanceof Error ? error.message : 'unknown',
  }));
}, 30_000);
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
  void paymentAccountRepository.markStaleSubaccountCreations().catch((error) => {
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

const emailOutboxProcessor = env.EMAIL_ENABLED ? new EmailOutboxProcessor(new PrismaEmailOutboxStore(emailEnvironment), new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!), new ResendEmailProvider(env.RESEND_API_KEY!), { sandboxAllowedRecipients: env.ASAAS_ENV === 'sandbox' ? env.EMAIL_SANDBOX_ALLOWED_RECIPIENTS.split(',').map((email) => email.trim()).filter(Boolean) : undefined }) : null;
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

const worker = new Worker<DocumentJob>(
  DOCUMENT_QUEUE_NAME,
  async (job) => documentHandler(job.data, { taskName: job.id, attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1 }),
  createQueueWorkerOptions(redisConnection, 2, 'documents'),
);

const weeklySimulationWorker = new Worker<WeeklySimulationJob>(
  WEEKLY_SIMULATION_QUEUE_NAME,
  async (job) => weeklySimulationHandler(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1, taskName: job.id }),
  createQueueWorkerOptions(redisConnection, 2, 'weeklySimulation'),
);

const paymentWebhookWorker = new Worker<PaymentWebhookJob>(
  PAYMENT_WEBHOOK_QUEUE_NAME,
  async (job) => handlePaymentWebhookTask(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts }),
  createQueueWorkerOptions(getPaymentWebhookQueueConnection(), 4, 'paymentWebhook'),
);

const questionBankMaterializationWorker = new Worker<QuestionBankMaterializationJob>(
  QUESTION_BANK_MATERIALIZATION_QUEUE_NAME,
  async (job) => questionBankHandler(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 3, taskName: job.id }),
  createQueueWorkerOptions(questionBankMaterializationQueueConnection, 2, 'questionBankMaterialization'),
);

weeklySimulationWorker.on('active', (job) => console.info('[weekly-simulation]', { event: 'weekly_simulation.worker_job_active', jobId: job.id, simulationId: job.data.simulationId }));
weeklySimulationWorker.on('stalled', (jobId) => console.warn('[weekly-simulation]', { event: 'weekly_simulation.worker_job_stalled', jobId }));

worker.on('ready', () => {
  console.log('Worker de documentos conectado ao Redis', {
    event: 'monitor.document_worker_ready',
    queue: DOCUMENT_QUEUE_NAME,
    concurrency: 2,
  });
});

worker.on('completed', (job) => {
  console.log('Job de documento concluido', {
    event: 'monitor.document_job_completed',
    jobId: job.id,
    documentId: job.data.documentId,
  });
});

worker.on('failed', (job, error) => {
  console.log('Job de documento falhou', {
    event: 'monitor.document_job_failed',
    jobId: job?.id,
    documentId: job?.data.documentId,
    attemptsMade: job?.attemptsMade,
    error,
  });

});

worker.on('error', (error) => {
  console.log('Erro no worker de documentos', { event: 'monitor.document_worker_error', error });
});

weeklySimulationWorker.on('ready', () => {
  console.log('Worker de simulados semanais conectado ao Redis', { event: 'monitor.weekly_simulation_worker_ready', queue: WEEKLY_SIMULATION_QUEUE_NAME, concurrency: 2 });
});

weeklySimulationWorker.on('completed', (job) => {
  console.log('Job de simulado semanal concluído', { event: 'monitor.weekly_simulation_job_completed', jobId: job.id, simulationId: job.data.simulationId });
});

weeklySimulationWorker.on('failed', (job, error) => {
  console.log('Job de simulado semanal falhou', { event: 'monitor.weekly_simulation_job_failed', jobId: job?.id, simulationId: job?.data.simulationId, attemptsMade: job?.attemptsMade, error: error.message });
});

weeklySimulationWorker.on('error', (error) => {
  console.log('Erro no worker de simulados semanais', { event: 'monitor.weekly_simulation_worker_error', error: error.message });
});

paymentWebhookWorker.on('ready', () => console.log('Worker de webhooks de pagamentos conectado ao Redis', { event: 'payments.webhook_worker_ready', queue: PAYMENT_WEBHOOK_QUEUE_NAME }));
paymentWebhookWorker.on('active', (job) => console.log('Job de webhook Asaas iniciado', { event: 'payments.webhook_job_active', jobId: job.id, eventId: job.data.eventId }));
paymentWebhookWorker.on('completed', (job, result) => console.log('Job de webhook Asaas concluído', { event: 'payments.webhook_job_completed', jobId: job.id, eventId: job.data.eventId, result }));
paymentWebhookWorker.on('failed', (job, error) => console.error('Falha no processamento de webhook de pagamento', { event: 'payments.webhook_job_failed', jobId: job?.id, eventId: job?.data.eventId, errorType: error.name }));

questionBankMaterializationWorker.on('active', (job) => console.info('Importação do acervo iniciada', { event: 'question_bank.materialization_worker_started', jobId: job.id, runId: job.data.runId, attemptsMade: job.attemptsMade }));
questionBankMaterializationWorker.on('completed', (job, result) => console.info('Importação do acervo finalizada', { event: 'question_bank.materialization_worker_completed', jobId: job.id, runId: job.data.runId, result }));
questionBankMaterializationWorker.on('failed', (job, error) => console.error('Falha na tentativa de importação do acervo', { event: 'question_bank.materialization_worker_failed', jobId: job?.id, runId: job?.data.runId, attemptsMade: job?.attemptsMade, error: error.message }));

const shutdown = async (signal: string) => {
  console.log('Encerramento do worker solicitado', { event: 'monitor.document_worker_shutdown', signal });
  stopWorkerHeartbeat();
  dailyChallengeScheduler?.stop();
  if (paymentWebhookRecoveryTimer) clearInterval(paymentWebhookRecoveryTimer);
  if (paymentAccountWebhookSyncTimer) clearInterval(paymentAccountWebhookSyncTimer);
  if (questionBankMaterializationRecoveryTimer) clearInterval(questionBankMaterializationRecoveryTimer);
  if (emailOutboxTimer) clearInterval(emailOutboxTimer);
  while (emailPollRunning) await new Promise((resolve) => setTimeout(resolve, 50));
  clearInterval(documentStageWatchdogTimer);
  if (chatImageCleanupTimer) clearInterval(chatImageCleanupTimer);
  await worker.close();
  await weeklySimulationWorker.close();
  await paymentWebhookWorker.close();
  await questionBankMaterializationWorker.close();
  await closeQuestionBankMaterializationQueue();
  await redisConnection.quit();
  await prisma.$disconnect();
  process.exit(0);
};

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
