import { runScheduledLease, type ScheduledLeaseStore } from '../scheduled-lease.js';
import { asItemError, ScheduledItemError } from './item-error.js';
import type { ScheduledSummary } from '../scheduled-routes.js';

type Input = { signal: AbortSignal; deadlineAt?: number; batchSize?: number };
type Item = { id: string; storagePath: string };
type Dependencies = { store: ScheduledLeaseStore; deleteExpired: (now: Date, limit: number) => Promise<{ selected: number; deleted: number }>; listExpired?: (now: Date, limit: number) => Promise<Item[]>; deleteItem?: (item: Item) => Promise<boolean> };

export function createChatImagesCleanupJob(deps: Dependencies) {
  return async (input: Input): Promise<ScheduledSummary> => {
    const deadline = input.deadlineAt ?? Date.now() + 20_000;
    const batchSize = Math.max(1, Math.min(1000, Math.floor(input.batchSize ?? 100)));
    input.signal.throwIfAborted();
    const outcome = await runScheduledLease(deps.store, 'chat-images-cleanup', async (leaseSignal, owner) => {
      const summary = { processed: 0, skipped: 0, failed: 0 };
      if (deps.listExpired && deps.deleteItem) {
        const items = await deps.listExpired(new Date(), batchSize);
        for (const item of items) {
          input.signal.throwIfAborted(); leaseSignal.throwIfAborted();
          if (Date.now() >= deadline) { summary.skipped++; continue; }
          try {
            const deleted = await deps.store.withFence('chat-images-cleanup', owner, async () => {
              input.signal.throwIfAborted(); leaseSignal.throwIfAborted();
              try { return await deps.deleteItem!(item); } catch (error) { throw asItemError(error); }
            });
            if (deleted) summary.processed++; else { summary.failed++; console.error({ event: 'scheduled.chat_image_item_failed' }); }
          } catch (error) {
            if (!(error instanceof ScheduledItemError)) throw error;
            summary.failed++; console.error({ event: 'scheduled.chat_image_item_failed', errorType: error.cause instanceof Error ? error.cause.name : 'UnknownError' });
          }
        }
        return summary;
      }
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
