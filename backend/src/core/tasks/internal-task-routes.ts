import type { FastifyInstance } from 'fastify';
import { authenticateCloudTask, createGoogleOidcVerifier, TaskAuthError, type OidcTokenVerifier } from './oidc-verifier.js';
import { runIdempotent, TaskInProgressError, TaskLeaseLostError, type ProcessedTaskStore } from './processed-tasks.js';
import { newFenceToken } from './domain-fence.js';
import { INTERNAL_TASKS_PREFIX, PermanentTaskError, queueFromRoute, type QueueName, type TaskHandler, type TaskHandlers } from './task-queue.js';

export type InternalTaskRoutesOptions = {
  handlers: TaskHandlers;
  invokerServiceAccount: string;
  /** URL pública base do serviço, usada para audience = base + caminho da rota. */
  baseUrl: string;
  audience?: string;
  verify?: OidcTokenVerifier;
  store: ProcessedTaskStore;
  /** Filas cuja idempotência já é garantida pelo próprio domínio (ex.: payments-webhooks via claim do evento). */
  domainIdempotentQueues?: QueueName[];
  maxAttempts?: Partial<Record<QueueName, number>>;
  validate?: Partial<Record<QueueName, (body: unknown) => boolean>>;
  /** POST /internal/tasks/reconcile-documents (Cloud Scheduler). */
  reconcileDocuments?: () => Promise<{ documents: string[]; jobs: number }>;
};

const defaultValidators: Record<QueueName, (body: unknown) => boolean> = {
  'payments-webhooks': (b) => isRecordWithString(b, 'eventId'),
  'monitor-documents': (b) => isRecordWithString(b, 'documentId'),
  'monitor-question-bank-materialization': (b) => isRecordWithString(b, 'runId'),
  'monitor-weekly-simulations': (b) => isRecordWithString(b, 'simulationId'),
  'document-stage-check': (b) => isUuid((b as { jobId?: unknown } | null)?.jobId) && isUuid((b as { documentId?: unknown } | null)?.documentId) && isRecordWithString(b, 'stage')
    && Number.isInteger((b as { attempts?: unknown }).attempts) && ((b as { attempts: number }).attempts) >= 0,
  'video-processing': (b) => isRecordWithString(b, 'videoId') && isRecordWithString(b, 'dispatchKey')
    && Number.isInteger((b as { version?: unknown }).version) && ((b as { version: number }).version) >= 1,
  'document-reading-copy': (b) => isUuid((b as { documentId?: unknown } | null)?.documentId),
  'email-outbox': (b) => isUuid((b as { outboxId?: unknown } | null)?.outboxId),
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value: unknown) { return typeof value === 'string' && UUID.test(value); }

function isRecordWithString(body: unknown, field: string) {
  return Boolean(body) && typeof body === 'object' && !Array.isArray(body) && typeof (body as Record<string, unknown>)[field] === 'string' && String((body as Record<string, unknown>)[field]).trim().length > 0;
}

export async function internalTaskRoutes(app: FastifyInstance, options: InternalTaskRoutesOptions) {
  const verify = options.verify ?? createGoogleOidcVerifier();
  const domainIdempotent = new Set(options.domainIdempotentQueues ?? ['payments-webhooks']);
  const base = options.baseUrl.replace(/\/+$/, '');

  if (options.reconcileDocuments) {
    const reconcile = options.reconcileDocuments;
    app.post(`${INTERNAL_TASKS_PREFIX}/reconcile-documents`, { config: { rateLimit: false } }, async (request, reply) => {
      try {
        await authenticateCloudTask(request.headers.authorization, options.audience ?? `${base}${request.url.split('?')[0]}`, options.invokerServiceAccount, verify);
      } catch (error) {
        if (error instanceof TaskAuthError) return reply.code(error.statusCode).send({ error: error.statusCode === 401 ? 'unauthorized' : 'forbidden' });
        throw error;
      }
      try {
        const result = await reconcile();
        request.log.info({ event: 'tasks.documents_reconciled', count: result.documents.length, jobs: result.jobs }, 'Documentos abandonados reconciliados');
        return reply.code(200).send({ status: 'ok', reconciled: result.documents.length, jobs: result.jobs });
      } catch (error) {
        request.log.error({ event: 'tasks.documents_reconcile_failed', errorType: error instanceof Error ? error.name : 'Unknown' }, 'Falha no reconciliador');
        return reply.code(500).send({ status: 'retry' });
      }
    });
  }

  app.post<{ Params: { route: string } }>(`${INTERNAL_TASKS_PREFIX}/:route`, { config: { rateLimit: false } }, async (request, reply) => {
    const queue = queueFromRoute(request.params.route);
    const handler = queue ? options.handlers[queue] as TaskHandler<QueueName> | undefined : undefined;
    if (!queue || !handler) return reply.code(404).send({ error: 'not_found' });

    try {
      await authenticateCloudTask(request.headers.authorization, options.audience ?? `${base}${request.url.split('?')[0]}`, options.invokerServiceAccount, verify);
    } catch (error) {
      if (error instanceof TaskAuthError) {
        request.log.warn({ event: 'tasks.internal_auth_rejected', queue, reason: error.reason }, 'Tarefa interna rejeitada');
        return reply.code(error.statusCode).send({ error: error.statusCode === 401 ? 'unauthorized' : 'forbidden' });
      }
      throw error;
    }

    const retryCount = Number(request.headers['x-cloudtasks-taskretrycount'] ?? 0) || 0;
    const taskName = String(request.headers['x-cloudtasks-taskname'] ?? '');
    const log = { queue, taskName, retryCount };

    if (!(options.validate?.[queue] ?? defaultValidators[queue])(request.body)) {
      request.log.warn({ ...log, event: 'tasks.internal_payload_discarded', reason: 'invalid_payload' }, 'Payload inválido descartado');
      return reply.code(200).send({ status: 'discarded', reason: 'invalid_payload' });
    }

    if (!domainIdempotent.has(queue) && !taskName) {
      // Fail-closed: sem nome não há chave de deduplicação; o Cloud Tasks sempre envia o header.
      request.log.warn({ ...log, event: 'tasks.internal_payload_discarded', reason: 'missing_task_name' }, 'Tarefa sem X-CloudTasks-TaskName descartada');
      return reply.code(200).send({ status: 'discarded', reason: 'missing_task_name' });
    }

    const context = { attempt: retryCount + 1, maxAttempts: options.maxAttempts?.[queue], taskName };
    try {
      if (domainIdempotent.has(queue)) {
        await handler(request.body as never, { ...context, fenceToken: newFenceToken() });
      } else {
        const outcome = await runIdempotent(options.store, queue, taskName, (signal, owner) => handler(request.body as never, { ...context, signal, fenceToken: owner }), { isPermanent: (e) => e instanceof PermanentTaskError });
        if (outcome.skipped) {
          request.log.info({ ...log, event: 'tasks.internal_duplicate_skipped' }, 'Entrega duplicada ignorada');
          return reply.code(200).send({ status: 'duplicate' });
        }
      }
      request.log.info({ ...log, event: 'tasks.internal_completed' }, 'Tarefa interna concluída');
      return reply.code(200).send({ status: 'ok' });
    } catch (error) {
      if (error instanceof PermanentTaskError) {
        request.log.warn({ ...log, event: 'tasks.internal_permanent_discarded', reason: error.reason }, 'Tarefa descartada por erro permanente');
        return reply.code(200).send({ status: 'discarded', reason: error.reason });
      }
      const status = error instanceof TaskInProgressError || error instanceof TaskLeaseLostError ? 503 : 500;
      request.log.error({ ...log, event: 'tasks.internal_transient_failure', errorType: error instanceof Error ? error.name : 'Unknown' }, 'Falha transitória; Cloud Tasks retentará');
      return reply.code(status).send({ status: 'retry' });
    }
  });
}
