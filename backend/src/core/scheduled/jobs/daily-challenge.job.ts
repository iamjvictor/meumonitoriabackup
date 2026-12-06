import { runScheduledLease, type ScheduledLeaseStore } from '../scheduled-lease.js';
import type { ScheduledSummary } from '../scheduled-routes.js';
import type { GenerateOptions } from '../../../modules/daily_challgens/services/daily-challenge-generation.service.js';

type Input = { signal: AbortSignal; deadlineAt?: number; batchSize?: number };
type Result = { created: number; existing: number; unavailable: number; failed: number; skipped: number };
type Dependencies = {
  store: ScheduledLeaseStore;
  generate: (now: Date, options: GenerateOptions) => Promise<Result>;
  /** Injectable clock; day rollover is decided in America/Sao_Paulo by the generation service. */
  now?: () => Date;
};

const isInfra = (error: unknown) => error instanceof Error && (error.name === 'ScheduledLeaseLostError' || error.name === 'AbortError' || error.name.startsWith('Prisma') || /database|postgres|connection|pool/i.test(error.message));

export function createDailyChallengeJob(deps: Dependencies) {
  return async (input: Input): Promise<ScheduledSummary> => {
    const deadlineAt = input.deadlineAt ?? Date.now() + 20_000; const maxCreate = Math.max(1, Math.min(500, Math.floor(input.batchSize ?? 500)));
    input.signal.throwIfAborted();
    const outcome = await runScheduledLease(deps.store, 'daily-challenge', async (signal, owner) => {
      const guardSignals = () => { signal.throwIfAborted(); input.signal.throwIfAborted(); };
      const result = await deps.generate((deps.now ?? (() => new Date()))(), {
        signal: AbortSignal.any([signal, input.signal]), deadlineAt, maxCreate, rethrow: isInfra,
        guard: async (effect) => { guardSignals(); return deps.store.withFence('daily-challenge', owner, async () => { guardSignals(); return effect(); }); },
      });
      return { processed: result.created, skipped: result.existing + result.unavailable + result.skipped, failed: result.failed };
    });
    return outcome.skipped ? { processed: 0, skipped: 1, failed: 0 } : outcome.result;
  };
}
