import { runScheduledLease, type ScheduledLeaseStore } from '../scheduled-lease.js';
import type { ScheduledSummary } from '../scheduled-routes.js';
import { asItemError, ScheduledItemError } from './item-error.js';

type Input = { signal: AbortSignal; deadlineAt?: number; batchSize?: number };
type Run = { id: string; attempts: number };
type Dependencies = {
  store: ScheduledLeaseStore;
  listRecoverable: (limit: number) => Promise<Run[]>;
  /** Must use a stable idempotency key per (runId, generation), e.g. enqueueQuestionBank(getTaskQueue(), id, generation). */
  enqueue: (runId: string, generation: number) => Promise<unknown>;
};

export function createQuestionBankRecoveryJob(deps: Dependencies) {
  return async (input: Input): Promise<ScheduledSummary> => {
    const deadline = input.deadlineAt ?? Date.now() + 20_000; const limit = Math.max(1, Math.min(100, Math.floor(input.batchSize ?? 100)));
    input.signal.throwIfAborted();
    const outcome = await runScheduledLease(deps.store, 'question-bank-recovery', async (signal, owner) => {
      const summary = { processed: 0, skipped: 0, failed: 0 };
      const runs = await deps.listRecoverable(limit);
      for (const run of runs) {
        signal.throwIfAborted(); input.signal.throwIfAborted();
        if (Date.now() >= deadline) { summary.skipped++; continue; }
        try {
          await deps.store.withFence('question-bank-recovery', owner, async () => {
            signal.throwIfAborted(); input.signal.throwIfAborted();
            try { await deps.enqueue(run.id, Math.floor(run.attempts / 3)); } catch (error) { throw asItemError(error); }
          });
          summary.processed++;
        } catch (error) {
          if (!(error instanceof ScheduledItemError)) throw error;
          summary.failed++; console.error({ event: 'scheduled.question_bank_recovery_failed', errorType: error.cause instanceof Error ? error.cause.name : 'UnknownError' });
        }
      }
      return summary;
    });
    return outcome.skipped ? { processed: 0, skipped: 1, failed: 0 } : outcome.result;
  };
}
