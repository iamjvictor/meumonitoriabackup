/**
 * Contrato R1 — fila de tarefas com driver por fila (bullmq | cloudtasks).
 * Seleção: TASK_QUEUE_DRIVER_<FILA> (ex.: TASK_QUEUE_DRIVER_PAYMENTS_WEBHOOKS=cloudtasks). Padrão: bullmq.
 */
import { createHash } from 'node:crypto';

export const TASK_QUEUES = {
  'payments-webhooks': { route: 'payments-webhook', envSuffix: 'PAYMENTS_WEBHOOKS' },
  'monitor-documents': { route: 'document', envSuffix: 'MONITOR_DOCUMENTS' },
  'monitor-question-bank-materialization': { route: 'question-bank', envSuffix: 'MONITOR_QUESTION_BANK_MATERIALIZATION' },
  'monitor-weekly-simulations': { route: 'weekly-simulation', envSuffix: 'MONITOR_WEEKLY_SIMULATIONS' },
  /** bullmq = legado: nenhuma tarefa é criada; o watchdog por polling do worker continua ativo. */
  'document-stage-check': { route: 'document-stage-check', envSuffix: 'DOCUMENT_STAGE_CHECK' },
  /** bullmq = legado: o worker de vídeo por polling (video_course_processing_jobs); não há fila BullMQ para ela. */
  'video-processing': { route: 'video-processing', envSuffix: 'VIDEO_PROCESSING' },
  /** Cópia de leitura (< 50 MiB) dos livros grandes. Só existe no driver cloudtasks; em bullmq nada é criado. */
  'document-reading-copy': { route: 'document-reading-copy', envSuffix: 'DOCUMENT_READING_COPY' },
  /** scheduler (padrão) = legado: nenhuma tarefa é criada; o Cloud Scheduler email-outbox processa a caixa de saída. */
  'email-outbox': { route: 'email-outbox', envSuffix: 'EMAIL_OUTBOX' },
} as const;

export type QueueName = keyof typeof TASK_QUEUES;

export const TASK_QUEUE_RETRY_POLICY = {
  'payments-webhooks': { maxAttempts: 10, minBackoffSeconds: 5, maxBackoffSeconds: 600, maxConcurrentDispatches: 5 },
  'monitor-documents': { maxAttempts: 5, minBackoffSeconds: 5, maxBackoffSeconds: 300, maxConcurrentDispatches: 2 },
  'monitor-question-bank-materialization': { maxAttempts: 5, minBackoffSeconds: 5, maxBackoffSeconds: 300, maxConcurrentDispatches: 2 },
  'monitor-weekly-simulations': { maxAttempts: 5, minBackoffSeconds: 5, maxBackoffSeconds: 300, maxConcurrentDispatches: 2 },
  'document-stage-check': { maxAttempts: 5, minBackoffSeconds: 5, maxBackoffSeconds: 300, maxConcurrentDispatches: 5 },
  'video-processing': { maxAttempts: 5, minBackoffSeconds: 10, maxBackoffSeconds: 300, maxConcurrentDispatches: 5 },
  'document-reading-copy': { maxAttempts: 3, minBackoffSeconds: 30, maxBackoffSeconds: 600, maxConcurrentDispatches: 1 },
  'email-outbox': { maxAttempts: 5, minBackoffSeconds: 10, maxBackoffSeconds: 300, maxConcurrentDispatches: 10 },
} as const satisfies Record<QueueName, { maxAttempts: number; minBackoffSeconds: number; maxBackoffSeconds: number; maxConcurrentDispatches: number }>;

export function retryWindowSeconds(queue: QueueName): number {
  const policy = TASK_QUEUE_RETRY_POLICY[queue];
  return policy.maxBackoffSeconds * policy.maxAttempts;
}

export type TaskPayloads = {
  'payments-webhooks': { eventId: string };
  'monitor-documents': { documentId: string };
  'monitor-question-bank-materialization': { runId: string };
  'monitor-weekly-simulations': { simulationId: string };
  'document-stage-check': { jobId: string; documentId: string; attempts: number; stage: string; /** início da etapa que originou a tarefa (ISO), usado para reagendar. */ stageStartedAt?: string };
  'video-processing': { videoId: string; version: number; dispatchKey: string };
  'document-reading-copy': { documentId: string };
  'email-outbox': { outboxId: string };
};

export type EnqueueOptions = {
  /** Chave estável de deduplicação (R6/R7). Vira jobId no BullMQ e nome da tarefa no Cloud Tasks. */
  idempotencyKey: string;
  delaySeconds?: number;
  /** Só driver bullmq: sobrescreve jobOptions registrados (ex.: attempts/backoff do reprocessamento). Ignorado no Cloud Tasks. */
  bullmqJobOptions?: { attempts?: number; backoff?: { type: 'exponential' | 'fixed'; delay: number } };
};

export interface TaskQueue {
  enqueue<Q extends QueueName>(queue: Q, payload: TaskPayloads[Q], opts: EnqueueOptions): Promise<void>;
}

export type TaskQueueDriverName = 'bullmq' | 'cloudtasks';

export const INTERNAL_TASKS_PREFIX = '/internal/tasks';

export function internalTaskPath(queue: QueueName): string {
  return `${INTERNAL_TASKS_PREFIX}/${TASK_QUEUES[queue].route}`;
}

export function queueFromRoute(route: string): QueueName | null {
  const entry = (Object.entries(TASK_QUEUES) as [QueueName, (typeof TASK_QUEUES)[QueueName]][]).find(([, value]) => value.route === route);
  return entry ? entry[0] : null;
}

export function resolveTaskQueueDriver(queue: QueueName, source: NodeJS.ProcessEnv = process.env): TaskQueueDriverName {
  const raw = source[`TASK_QUEUE_DRIVER_${TASK_QUEUES[queue].envSuffix}`]?.trim().toLowerCase();
  if (!raw || raw === 'bullmq') return 'bullmq';
  // email-outbox: "scheduler" é o nome documentado do modo legado (sem tarefa; o Cloud Scheduler processa).
  if (raw === 'scheduler' && queue === 'email-outbox') return 'bullmq';
  if (raw === 'cloudtasks') return 'cloudtasks';
  throw new Error(`TASK_QUEUE_DRIVER_${TASK_QUEUES[queue].envSuffix} inválido: ${raw}`);
}

/**
 * R7 — nome de tarefa permitido pelo Cloud Tasks: [A-Za-z0-9_-]{1,500}.
 * Inclui hash para evitar colisão entre chaves que diferem só em caracteres substituídos.
 */
export function cloudTaskId(queue: QueueName, idempotencyKey: string): string {
  if (!idempotencyKey.trim()) throw new Error('idempotencyKey obrigatória');
  const safe = idempotencyKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 400);
  const digest = createHash('sha256').update(`${queue}\0${idempotencyKey}`).digest('hex').slice(0, 16);
  return `${safe}-${digest}`;
}

/** R5 — erro permanente: rota responde 2xx e registra descarte. Qualquer outro erro é transitório (5xx). */
export class PermanentTaskError extends Error {
  constructor(message: string, readonly reason = 'permanent') {
    super(message);
    this.name = 'PermanentTaskError';
  }
}

/**
 * signal: abortado quando o lease da entrega deixa de estar garantido (renovação falhou/perdida).
 * Handlers devem chamar signal.throwIfAborted() imediatamente antes de cada efeito e repassar o signal quando possível.
 */
export type TaskContext = { attempt: number; maxAttempts?: number; taskName?: string; signal?: AbortSignal;
  /** Token de fencing de domínio (owner do processed_tasks ou UUID por job BullMQ). Ver domain-fence.ts. */
  fenceToken?: string };
export type TaskHandler<Q extends QueueName> = (payload: TaskPayloads[Q], context: TaskContext) => Promise<unknown>;
export type TaskHandlers = { [Q in QueueName]?: TaskHandler<Q> };

/** jobId válido no BullMQ (não aceita ':'): troca ':' por '_'. */
export function bullmqJobId(idempotencyKey: string): string {
  return idempotencyKey.replace(/:/g, '_');
}
