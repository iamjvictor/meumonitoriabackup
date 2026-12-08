/**
 * E-mail transacional: grava na caixa de saída dentro da transação do evento e dispara na hora, depois do commit,
 * uma tarefa Cloud Tasks `/internal/tasks/email-outbox` (driver TASK_QUEUE_DRIVER_EMAIL_OUTBOX=cloudtasks).
 *
 * Uso:
 *   await transactionWithEmails(prisma, async (tx) => {
 *     ...efeitos do evento...
 *     await enqueueTransactionalEmail(tx, { purpose, recipient, idempotencyKey, template: buildX, data });
 *   });
 *
 * Sem `transactionWithEmails` (ex.: prisma.$transaction direto) o e-mail continua gravado e sai pela rede de segurança
 * do Cloud Scheduler; um aviso `email_outbox.dispatch_not_tracked` é registrado.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';
import { getTaskQueue, resolveTaskQueueDriver, type TaskQueue } from '../../core/tasks/index.js';
import { EmailOutboxCipher } from './outbox-crypto.js';
import { EmailOutboxRepository } from './outbox.repository.js';

export type TransactionalEmailContent = { subject: string; html: string; text: string };
export type TransactionalEmailTemplate<D> = (data: D) => TransactionalEmailContent;

export type EnqueueTransactionalEmailInput<D> = {
  /** Ex.: PURCHASE_CONFIRMED, SPONSORED_SEAT_INVITATION. */
  purpose: string;
  recipient: string;
  /** Chave estável do evento; a mesma chave nunca gera dois e-mails. Ex.: `PURCHASE_CONFIRMED:<paymentId>:<evento>`. */
  idempotencyKey: string;
  template: TransactionalEmailTemplate<D>;
  data: D;
};

export type EnqueueTransactionalEmailResult = { outboxId: string; duplicate: boolean };

export type TransactionalEmailDeps = {
  outbox?: Pick<EmailOutboxRepository, 'enqueue'>;
  from?: string;
};

type Tx = Prisma.TransactionClient;

/** IDs gravados por transação ainda aberta; disparados por transactionWithEmails depois do commit. */
const pendingByTransaction = new WeakMap<object, string[]>();

let defaultDeps: { outbox: Pick<EmailOutboxRepository, 'enqueue'>; from: string } | null | undefined;
function resolveDefaultDeps() {
  if (defaultDeps !== undefined) return defaultDeps;
  defaultDeps = env.EMAIL_ENABLED
    ? { outbox: new EmailOutboxRepository(new EmailOutboxCipher(env.EMAIL_OUTBOX_ENCRYPTION_KEY!)), from: env.EMAIL_FROM! }
    : null;
  return defaultDeps;
}
/** Somente testes. */
export function setTransactionalEmailDepsForTests(deps: { outbox: Pick<EmailOutboxRepository, 'enqueue'>; from: string } | null | undefined) { defaultDeps = deps; }

/**
 * Grava o e-mail na caixa de saída usando a transação do evento. Retorna null quando EMAIL_ENABLED=false.
 * Não envia nada nem chama a fila aqui: o disparo acontece só depois do commit.
 */
export async function enqueueTransactionalEmail<D>(tx: Tx, input: EnqueueTransactionalEmailInput<D>, deps: TransactionalEmailDeps = {}): Promise<EnqueueTransactionalEmailResult | null> {
  const base = deps.outbox && deps.from ? { outbox: deps.outbox, from: deps.from } : resolveDefaultDeps();
  if (!base) return null;
  const outbox = deps.outbox ?? base.outbox;
  const from = deps.from ?? base.from;
  if (!input.recipient.trim()) throw new Error('Transactional email recipient is required');
  const content = input.template(input.data);
  const result = await outbox.enqueue(tx, {
    idempotencyKey: input.idempotencyKey,
    purpose: input.purpose,
    recipient: input.recipient,
    payload: { from, to: input.recipient, subject: content.subject, html: content.html, text: content.text },
  });
  trackAfterCommit(tx, result.id, input.purpose);
  return { outboxId: result.id, duplicate: result.duplicate };
}

/** Registra um outboxId para disparo após o commit (usado também por quem grava pela EmailOutboxRepository direto). */
export function trackAfterCommit(tx: Tx, outboxId: string, purpose?: string) {
  const pending = pendingByTransaction.get(tx);
  if (pending) { if (!pending.includes(outboxId)) pending.push(outboxId); return; }
  console.warn({ event: 'email_outbox.dispatch_not_tracked', purpose, reason: 'transaction_not_wrapped' });
}

/**
 * Isola a escrita opcional da outbox para preservar os efeitos do pagamento mesmo se ela falhar.
 * Itens revertidos no savepoint também saem da lista de tarefas pós-commit.
 */
export async function enqueueOptionalEmails(tx: Tx, context: { paymentId?: string; subscriptionId?: string }, enqueue: () => Promise<void>) {
  const pending = pendingByTransaction.get(tx);
  const originalLength = pending?.length ?? 0;
  await tx.$executeRaw`SAVEPOINT purchase_email_outbox`;
  try {
    await enqueue();
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT purchase_email_outbox`;
    if (pending) pending.length = originalLength;
    console.warn({ event: 'email_intent_write_failed', ...context, errorType: error instanceof Error ? error.name : 'UnknownError' });
  }
  await tx.$executeRaw`RELEASE SAVEPOINT purchase_email_outbox`;
}

/**
 * Igual a database.$transaction(fn), mas dispara as tarefas dos e-mails gravados depois do commit.
 * Rollback → nenhuma tarefa. Falha ao enfileirar → só log (a rede de segurança envia depois).
 */
export async function transactionWithEmails<T>(
  database: Pick<PrismaClient, '$transaction'>,
  fn: (tx: Tx) => Promise<T>,
  options: { transaction?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel }; dispatch?: DispatchDeps } = {},
): Promise<T> {
  const collected: string[] = [];
  const result = await database.$transaction(async (tx) => {
    collected.length = 0; // nova tentativa da transação descarta IDs anteriores
    pendingByTransaction.set(tx, collected);
    return fn(tx);
  }, options.transaction);
  await dispatchEmailOutbox(collected, options.dispatch);
  return result;
}

export type DispatchDeps = { queue?: TaskQueue; env?: NodeJS.ProcessEnv };

/** Nome determinístico por tentativa: `email-<outboxId>-<attempt>`; o mesmo nome não cria duas tarefas. */
export function emailOutboxTaskKey(outboxId: string, attempt: number) { return `email-${outboxId}-${attempt}`; }

/** Enfileira uma tarefa por outboxId. Nunca lança. Retorna quantas foram enfileiradas. */
export async function dispatchEmailOutbox(outboxIds: readonly string[], deps: DispatchDeps = {}, schedule: { attempt?: number; runAt?: Date | null } = {}): Promise<number> {
  if (!outboxIds.length) return 0;
  let driver;
  try { driver = resolveTaskQueueDriver('email-outbox', deps.env ?? process.env); } catch (error) {
    console.error({ event: 'email_outbox.dispatch_failed', reason: 'invalid_driver', errorType: error instanceof Error ? error.name : 'UnknownError' });
    return 0;
  }
  if (driver !== 'cloudtasks') return 0;
  const queue = deps.queue ?? getTaskQueue();
  const delaySeconds = schedule.runAt ? Math.max(0, Math.ceil((schedule.runAt.getTime() - Date.now()) / 1000)) : 0;
  let enqueued = 0;
  for (const outboxId of new Set(outboxIds)) {
    try {
      await queue.enqueue('email-outbox', { outboxId }, { idempotencyKey: emailOutboxTaskKey(outboxId, schedule.attempt ?? 0), delaySeconds: delaySeconds || undefined });
      enqueued++;
    } catch (error) {
      console.warn({ event: 'email_outbox.dispatch_failed', outboxId, errorType: error instanceof Error ? error.name : 'UnknownError' });
    }
  }
  return enqueued;
}
