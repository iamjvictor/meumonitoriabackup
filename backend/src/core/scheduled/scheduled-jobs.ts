import type { ScheduledName, ScheduledSummary } from './scheduled-routes.js';

type Dependencies = {
  listEmails: (limit: number) => Promise<Array<{ id: string }>>;
  processEmail: (id: string) => Promise<{ claimed: boolean; status?: string }>;
  recoverPayments: () => Promise<number>;
  recoverAccounts: () => Promise<number>;
  recoverQuestions: () => Promise<{ found: number; enqueued: number }>;
  cleanImages: () => Promise<{ selected: number; deleted: number }>;
  generateChallenge: () => Promise<{ created: number; existing: number; unavailable: number }>;
};

export function createScheduledJobs(deps: Dependencies) {
  return async (name: ScheduledName): Promise<ScheduledSummary> => {
    switch (name) {
      case 'email-outbox': {
        const messages = await deps.listEmails(10);
        const result = { processed: 0, skipped: 0, failed: 0 };
        for (const message of messages) {
          const status = await deps.processEmail(message.id);
          if (!status.claimed) result.skipped++;
          else if (status.status === 'ACCEPTED') result.processed++;
          else result.failed++;
        }
        return result;
      }
      case 'payment-webhooks-recovery': return { processed: await deps.recoverPayments(), skipped: 0, failed: 0 };
      case 'payment-account-webhooks-sync': return { processed: await deps.recoverAccounts(), skipped: 0, failed: 0 };
      case 'question-bank-recovery': { const r = await deps.recoverQuestions(); return { processed: r.enqueued, skipped: 0, failed: r.found - r.enqueued }; }
      case 'chat-images-cleanup': { const r = await deps.cleanImages(); return { processed: r.deleted, skipped: r.selected - r.deleted, failed: 0 }; }
      case 'daily-challenge': { const r = await deps.generateChallenge(); return { processed: r.created, skipped: r.existing + r.unavailable, failed: 0 }; }
    }
  };
}
