/**
 * Handler da tarefa `/internal/tasks/email-outbox` ({ outboxId }).
 * - ACCEPTED, FAILED, BLOCKED, UNCERTAIN ou sem claim (já processado / ainda não vencido) → 200.
 * - RETRY → agenda nova tarefa `email-<id>-<attempts>` para nextAttemptAt e responde 200 (não usa o retry da fila).
 * - Erro de infraestrutura (banco) → lança; a rota responde 5xx e o Cloud Tasks retenta.
 */
import type { DispatchDeps } from './transactional-email.js';
import { dispatchEmailOutbox } from './transactional-email.js';

export type EmailOutboxTaskDeps = {
  process: (id: string) => Promise<{ claimed: boolean; status?: string }>;
  findSchedule: (id: string) => Promise<{ status: string; attempts: number; nextAttemptAt: Date | null } | null>;
  dispatch?: DispatchDeps;
  reschedule?: typeof dispatchEmailOutbox;
};

export function createEmailOutboxTaskHandler(deps: EmailOutboxTaskDeps) {
  const reschedule = deps.reschedule ?? dispatchEmailOutbox;
  return async (payload: { outboxId: string }, context: { signal?: AbortSignal } = {}): Promise<{ outcome: string }> => {
    context.signal?.throwIfAborted();
    const result = await deps.process(payload.outboxId);
    if (!result.claimed) return { outcome: 'not_claimed' };
    if (result.status === 'RETRY') {
      const schedule = await deps.findSchedule(payload.outboxId);
      if (schedule?.status === 'RETRY') {
        const enqueued = await reschedule([payload.outboxId], deps.dispatch, { attempt: schedule.attempts, runAt: schedule.nextAttemptAt });
        if (!enqueued) console.warn({ event: 'email_outbox.retry_not_scheduled', outboxId: payload.outboxId });
      }
    }
    if (result.status && result.status !== 'ACCEPTED') console.warn({ event: 'email_outbox.task_outcome', outboxId: payload.outboxId, status: result.status });
    return { outcome: result.status ?? 'unknown' };
  };
}
