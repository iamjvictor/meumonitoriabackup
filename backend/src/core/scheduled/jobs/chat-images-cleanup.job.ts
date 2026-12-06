import { runScheduledLease, type ScheduledLeaseStore } from '../scheduled-lease.js';
import type { ScheduledSummary } from '../scheduled-routes.js';

type Input = { signal: AbortSignal; deadlineAt?: number; batchSize?: number };
type Dependencies = { store: ScheduledLeaseStore; deleteExpired: (now: Date, limit: number) => Promise<{ selected: number; deleted: number }> };

export function createChatImagesCleanupJob(deps: Dependencies) {
  return async (input: Input): Promise<ScheduledSummary> => {
    const deadline = input.deadlineAt ?? Date.now() + 20_000;
    const batchSize = Math.max(1, Math.min(1000, Math.floor(input.batchSize ?? 100)));
    input.signal.throwIfAborted();
    const outcome = await runScheduledLease(deps.store, 'chat-images-cleanup', async (leaseSignal, owner) => {
      const summary = { processed: 0, skipped: 0, failed: 0 };
      for (let i = 0; i < batchSize; i++) {
        input.signal.throwIfAborted(); leaseSignal.throwIfAborted();
        if (Date.now() >= deadline) break;
        const result = await deps.store.withFence('chat-images-cleanup', owner, async () => {
          input.signal.throwIfAborted(); leaseSignal.throwIfAborted();
          return deps.deleteExpired(new Date(), 1);
        });
        if (!result.selected) break;
        summary.processed += result.deleted;
        if (result.deleted < result.selected) { summary.failed += result.selected - result.deleted; console.error({ event: 'scheduled.chat_image_item_failed' }); break; }
      }
      return summary;
    });
    return outcome.skipped ? { processed: 0, skipped: 1, failed: 0 } : outcome.result;
  };
}
