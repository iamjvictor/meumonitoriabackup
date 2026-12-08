import { runScheduledLease, type ScheduledLeaseStore } from '../scheduled-lease.js';
import { asItemError, ScheduledItemError } from './item-error.js';
import type { ScheduledSummary } from '../scheduled-routes.js';

type Input = { signal: AbortSignal; deadlineAt?: number; batchSize?: number };
type Dependencies = { reconcile?: (input: { signal: AbortSignal; deadlineAt: number }) => Promise<number>; store: ScheduledLeaseStore; listPending: (limit: number) => Promise<Array<{ id: string }>>; process: (id: string) => Promise<{ claimed: boolean; status?: string }> };

export function createEmailOutboxJob(deps: Dependencies) {
  return async (input: Input): Promise<ScheduledSummary> => {
    const deadline = input.deadlineAt ?? Date.now() + 20_000;
    const batchSize = Math.max(1, Math.min(100, Math.floor(input.batchSize ?? 10)));
    input.signal.throwIfAborted();
    const outcome = await runScheduledLease(deps.store, 'email-outbox', async (leaseSignal, owner) => {
      const summary = { processed: 0, skipped: 0, failed: 0 };
      if (deps.reconcile) {
        const signal = AbortSignal.any([input.signal, leaseSignal]);
        try {
          await deps.reconcile({ signal, deadlineAt: deadline });
        } catch (error) {
          signal.throwIfAborted();
          summary.failed++;
          console.error({ event: 'scheduled.email_reconciliation_failed', errorType: error instanceof Error ? error.name : 'UnknownError' });
        }
      }
      const items = await deps.listPending(batchSize);
      for (const item of items) {
        input.signal.throwIfAborted(); leaseSignal.throwIfAborted();
        if (Date.now() >= deadline) { summary.skipped++; continue; }
        try {
          const result = await deps.store.withFence('email-outbox', owner, async () => {
            input.signal.throwIfAborted(); leaseSignal.throwIfAborted();
            try { return await deps.process(item.id); } catch (error) { throw asItemError(error); }
          });
          if (!result.claimed) summary.skipped++;
          else if (result.status === 'ACCEPTED') summary.processed++;
          else { summary.failed++; console.error({ event: 'scheduled.email_item_failed', status: result.status }); }
        } catch (error) {
          if (!(error instanceof ScheduledItemError)) throw error;
          summary.failed++;
          console.error({ event: 'scheduled.email_item_failed', errorType: error.cause instanceof Error ? error.cause.name : 'UnknownError' });
        }
      }
      return summary;
    });
    return outcome.skipped ? { processed: 0, skipped: 1, failed: 0 } : outcome.result;
  };
}
