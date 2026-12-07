/**
 * Consumidores BullMQ do worker, criados só para as filas com TASK_QUEUE_DRIVER_<FILA>=bullmq.
 * Com a fila em cloudtasks não há Worker, listeners nem conexão de fila ao Redis para ela.
 * As conexões são obtidas sob demanda (connectionFor) para não abrir Redis por import.
 */
import { resolveTaskQueueDriver, type QueueName } from '../core/tasks/task-queue.js';
import { createQueueWorkerOptions, type QueueKind } from './worker-options.js';
import { bullMqPrefix, type RedisEnvironment } from '../core/redis-environment.js';

export type ConsumerJob<T> = { id?: string; data: T; attemptsMade: number; opts: { attempts?: number } };
export type ConsumerWorker = { on(event: string, listener: (...args: any[]) => void): unknown; close(): Promise<void> };
export type WorkerConstructor = new (name: string, processor: (job: ConsumerJob<any>) => Promise<unknown>, options: Record<string, unknown>) => ConsumerWorker;

export type ConsumerHandlers = {
  document: (data: { documentId: string }, ctx: { taskName?: string; attempt: number; maxAttempts: number }) => Promise<unknown>;
  weeklySimulation: (data: { simulationId: string }, ctx: { taskName?: string; attempt: number; maxAttempts: number }) => Promise<unknown>;
  paymentWebhook: (data: { eventId: string }, ctx: { attempt: number; maxAttempts?: number }) => Promise<unknown>;
  questionBank: (data: { runId: string }, ctx: { taskName?: string; attempt: number; maxAttempts: number }) => Promise<unknown>;
};

type Spec = {
  queue: QueueName; kind: QueueKind; concurrency: number;
  process: (handlers: ConsumerHandlers, job: ConsumerJob<any>) => Promise<unknown>;
  listen: (worker: ConsumerWorker) => void;
};

const SPECS: Spec[] = [
  {
    queue: 'monitor-documents', kind: 'documents', concurrency: 2,
    process: (h, job) => h.document(job.data, { taskName: job.id, attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1 }),
    listen: (w) => {
      w.on('ready', () => console.log('Worker de documentos conectado ao Redis', { event: 'monitor.document_worker_ready', queue: 'monitor-documents', concurrency: 2 }));
      w.on('completed', (job: ConsumerJob<{ documentId: string }>) => console.log('Job de documento concluido', { event: 'monitor.document_job_completed', jobId: job.id, documentId: job.data.documentId }));
      w.on('failed', (job: ConsumerJob<{ documentId: string }> | undefined, error: unknown) => console.log('Job de documento falhou', { event: 'monitor.document_job_failed', jobId: job?.id, documentId: job?.data.documentId, attemptsMade: job?.attemptsMade, error }));
      w.on('error', (error: unknown) => console.log('Erro no worker de documentos', { event: 'monitor.document_worker_error', error }));
    },
  },
  {
    queue: 'monitor-weekly-simulations', kind: 'weeklySimulation', concurrency: 2,
    process: (h, job) => h.weeklySimulation(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 1, taskName: job.id }),
    listen: (w) => {
      w.on('active', (job: ConsumerJob<{ simulationId: string }>) => console.info('[weekly-simulation]', { event: 'weekly_simulation.worker_job_active', jobId: job.id, simulationId: job.data.simulationId }));
      w.on('stalled', (jobId: string) => console.warn('[weekly-simulation]', { event: 'weekly_simulation.worker_job_stalled', jobId }));
      w.on('ready', () => console.log('Worker de simulados semanais conectado ao Redis', { event: 'monitor.weekly_simulation_worker_ready', queue: 'monitor-weekly-simulations', concurrency: 2 }));
      w.on('completed', (job: ConsumerJob<{ simulationId: string }>) => console.log('Job de simulado semanal concluído', { event: 'monitor.weekly_simulation_job_completed', jobId: job.id, simulationId: job.data.simulationId }));
      w.on('failed', (job: ConsumerJob<{ simulationId: string }> | undefined, error: Error) => console.log('Job de simulado semanal falhou', { event: 'monitor.weekly_simulation_job_failed', jobId: job?.id, simulationId: job?.data.simulationId, attemptsMade: job?.attemptsMade, error: error.message }));
      w.on('error', (error: Error) => console.log('Erro no worker de simulados semanais', { event: 'monitor.weekly_simulation_worker_error', error: error.message }));
    },
  },
  {
    queue: 'payments-webhooks', kind: 'paymentWebhook', concurrency: 4,
    process: (h, job) => h.paymentWebhook(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts }),
    listen: (w) => {
      w.on('ready', () => console.log('Worker de webhooks de pagamentos conectado ao Redis', { event: 'payments.webhook_worker_ready', queue: 'payments-webhooks' }));
      w.on('active', (job: ConsumerJob<{ eventId: string }>) => console.log('Job de webhook Asaas iniciado', { event: 'payments.webhook_job_active', jobId: job.id, eventId: job.data.eventId }));
      w.on('completed', (job: ConsumerJob<{ eventId: string }>, result: unknown) => console.log('Job de webhook Asaas concluído', { event: 'payments.webhook_job_completed', jobId: job.id, eventId: job.data.eventId, result }));
      w.on('failed', (job: ConsumerJob<{ eventId: string }> | undefined, error: Error) => console.error('Falha no processamento de webhook de pagamento', { event: 'payments.webhook_job_failed', jobId: job?.id, eventId: job?.data.eventId, errorType: error.name }));
    },
  },
  {
    queue: 'monitor-question-bank-materialization', kind: 'questionBankMaterialization', concurrency: 2,
    process: (h, job) => h.questionBank(job.data, { attempt: job.attemptsMade + 1, maxAttempts: job.opts.attempts ?? 3, taskName: job.id }),
    listen: (w) => {
      w.on('active', (job: ConsumerJob<{ runId: string }>) => console.info('Importação do acervo iniciada', { event: 'question_bank.materialization_worker_started', jobId: job.id, runId: job.data.runId, attemptsMade: job.attemptsMade }));
      w.on('completed', (job: ConsumerJob<{ runId: string }>, result: unknown) => console.info('Importação do acervo finalizada', { event: 'question_bank.materialization_worker_completed', jobId: job.id, runId: job.data.runId, result }));
      w.on('failed', (job: ConsumerJob<{ runId: string }> | undefined, error: Error) => console.error('Falha na tentativa de importação do acervo', { event: 'question_bank.materialization_worker_failed', jobId: job?.id, runId: job?.data.runId, attemptsMade: job?.attemptsMade, error: error.message }));
    },
  },
];

export async function startQueueConsumers(deps: {
  Worker: WorkerConstructor;
  handlers: ConsumerHandlers;
  /** Conexão Redis da fila; chamada só para filas em bullmq. */
  connectionFor: (queue: QueueName) => unknown | Promise<unknown>;
  /** Fecha recursos próprios da fila (ex.: Queue de produção), só para filas iniciadas. */
  closeExtra?: (queue: QueueName) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  environment?: RedisEnvironment;
}) {
  const env = deps.env ?? process.env;
  const started: Array<{ queue: QueueName; worker: ConsumerWorker }> = [];
  for (const spec of SPECS) {
    if (resolveTaskQueueDriver(spec.queue, env) !== 'bullmq') continue;
    const connection = await deps.connectionFor(spec.queue);
    const worker = new deps.Worker(spec.queue, (job) => spec.process(deps.handlers, job), createQueueWorkerOptions(connection, spec.concurrency, spec.kind, bullMqPrefix(deps.environment ?? 'production')));
    spec.listen(worker);
    started.push({ queue: spec.queue, worker });
  }
  console.log('Consumidores BullMQ do worker', { event: 'worker.bullmq_consumers', queues: started.map(({ queue }) => queue) });
  return {
    queues: started.map(({ queue }) => queue),
    /** Fecha todas as filas mesmo se alguma falhar; erros viram log JSON e o shutdown segue. */
    async close() {
      const failures: QueueName[] = [];
      for (const { queue, worker } of started) {
        for (const [step, action] of [['worker', () => worker.close()], ['extra', () => deps.closeExtra?.(queue)]] as const) {
          try { await action(); } catch (error) {
            failures.push(queue);
            console.error(JSON.stringify({ level: 'error', event: 'worker.bullmq_consumer_close_failed', queue, step, error: error instanceof Error ? { name: error.name, message: error.message } : String(error) }));
          }
        }
      }
      return { failures };
    },
  };
}
