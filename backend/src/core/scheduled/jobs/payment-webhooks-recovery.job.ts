import { runScheduledLease, type ScheduledLeaseStore } from '../scheduled-lease.js';
import type { ScheduledSummary } from '../scheduled-routes.js';
import { asItemError, ScheduledItemError } from './item-error.js';

type Input = { signal: AbortSignal; deadlineAt?: number; batchSize?: number };
type Dependencies = { store: ScheduledLeaseStore; markExhausted: (limit: number) => Promise<number>; listRecoverable: (limit: number) => Promise<Array<{ id: string }>>; enqueue: (id: string) => Promise<unknown> };
export function createPaymentWebhooksRecoveryJob(deps: Dependencies) {
  return async (input: Input): Promise<ScheduledSummary> => {
    const deadline = input.deadlineAt ?? Date.now() + 20_000; const limit = Math.max(1, Math.min(100, Math.floor(input.batchSize ?? 100)));
    input.signal.throwIfAborted();
    const outcome = await runScheduledLease(deps.store, 'payment-webhooks-recovery', async (signal, owner) => {
      const summary = { processed: 0, skipped: 0, failed: 0 };
      await deps.store.withFence('payment-webhooks-recovery', owner, async () => { signal.throwIfAborted(); input.signal.throwIfAborted(); await deps.markExhausted(limit); });
      const items = await deps.listRecoverable(limit);
      for (const item of items) {
        signal.throwIfAborted(); input.signal.throwIfAborted(); if (Date.now() >= deadline) { summary.skipped++; continue; }
        try { await deps.store.withFence('payment-webhooks-recovery', owner, async () => { signal.throwIfAborted(); input.signal.throwIfAborted(); try { await deps.enqueue(item.id); } catch (error) { throw asItemError(error); } }); summary.processed++; }
        catch (error) { if (!(error instanceof ScheduledItemError)) throw error; summary.failed++; console.error({ event: 'scheduled.payment_webhook_failed', errorType: error.cause instanceof Error ? error.cause.name : 'UnknownError' }); }
      }
      return summary;
    });
    return outcome.skipped ? { processed: 0, skipped: 1, failed: 0 } : outcome.result;
  };
}
