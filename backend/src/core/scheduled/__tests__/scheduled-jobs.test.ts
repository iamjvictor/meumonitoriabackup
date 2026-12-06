import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduledJobs } from '../scheduled-jobs.js';

test('email outbox respects batch limit and does not send claimed records twice', async () => {
  const pending = new Set(['one']); let sends = 0; let requested = 0;
  const jobs = createScheduledJobs({
    listEmails: async (limit) => { requested = limit; return [...pending].map((id) => ({ id })); },
    processEmail: async (id) => { if (!pending.delete(id)) return { claimed: false }; sends++; return { claimed: true, status: 'ACCEPTED' }; },
    recoverPayments: async () => 0, recoverAccounts: async () => 0,
    recoverQuestions: async () => ({ found: 0, enqueued: 0 }), cleanImages: async () => ({ selected: 0, deleted: 0 }),
    generateChallenge: async () => ({ created: 0, existing: 0, unavailable: 0 }),
  });
  assert.deepEqual(await jobs('email-outbox'), { processed: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await jobs('email-outbox'), { processed: 0, skipped: 0, failed: 0 });
  assert.equal(requested, 10); assert.equal(sends, 1);
});
