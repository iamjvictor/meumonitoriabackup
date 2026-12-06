import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermanentTaskError } from '../task-queue.js';
import { createDocumentHandler, createQuestionBankHandler, createWeeklySimulationHandler } from './handlers.js';

test('document forwards attempt and marks final failure once', async () => {
  const calls: unknown[] = [];
  const handler = createDocumentHandler({ process: async (...args) => { calls.push(args); throw new Error('failed'); } }, async (...args) => { calls.push(args); });
  await assert.rejects(handler({ documentId: 'doc' }, { attempt: 2, maxAttempts: 3, taskName: 'job' }));
  assert.equal(calls.length, 1);
  await assert.rejects(handler({ documentId: 'doc' }, { attempt: 3, maxAttempts: 3, taskName: 'job' }));
  assert.deepEqual(calls[1], ['doc', { jobId: 'job', attempt: 3, signal: undefined, fenceToken: undefined }]);
  assert.deepEqual(calls[2], ['doc', 'failed']);
});
test('question bank and weekly handlers forward arguments', async () => {
  const calls: unknown[] = [];
  await createQuestionBankHandler({ process: async (...args) => { calls.push(args); } })({ runId: 'run' }, { attempt: 2, maxAttempts: 5 });
  await createWeeklySimulationHandler({ process: async (...args) => { calls.push(args); } })({ simulationId: 'sim' }, { attempt: 1 });
  assert.deepEqual(calls, [['run', 2, 5, undefined, undefined], ['sim', undefined, undefined]]);
});
test('invalid payloads are permanent errors', async () => {
  for (const handler of [createDocumentHandler({ process: async () => {} }, async () => {}), createQuestionBankHandler({ process: async () => {} }), createWeeklySimulationHandler({ process: async () => {} })]) {
    await assert.rejects((handler as Function)(null, { attempt: 1 }), PermanentTaskError);
    await assert.rejects((handler as Function)({}, { attempt: 1 }), PermanentTaskError);
  }
});
