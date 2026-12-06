import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enqueueDocument, enqueueQuestionBank, enqueueWeeklySimulation } from './producer.js';
import type { TaskQueue } from './task-queue.js';

test('producer sends keys and per-job retry overrides', async () => {
  const calls: unknown[] = [];
  const queue: TaskQueue = { async enqueue(...args) { calls.push(args); } };
  await enqueueDocument(queue, 'doc');
  await enqueueDocument(queue, 'doc', 'run-1');
  await enqueueQuestionBank(queue, 'run', 2);
  await enqueueWeeklySimulation(queue, 'sim');
  assert.deepEqual(calls, [
    ['monitor-documents', { documentId: 'doc' }, { idempotencyKey: 'doc:process' }],
    ['monitor-documents', { documentId: 'doc' }, { idempotencyKey: 'doc:process:run-1', bullmqJobOptions: { attempts: 2, backoff: { type: 'exponential', delay: 1000 } } }],
    ['monitor-question-bank-materialization', { runId: 'run' }, { idempotencyKey: 'question-bank-materialization-run-2' }],
    ['monitor-weekly-simulations', { simulationId: 'sim' }, { idempotencyKey: 'weekly-simulation-sim' }],
  ]);
});

test('BullMQ retains question bank and weekly job names and options', async () => {
  const { BullMqTaskQueue } = await import('./drivers/bullmq-task-queue.js');
  const { QUESTION_BANK_MATERIALIZATION_JOB_OPTIONS } = await import('../../queues/question-bank-materialization.queue-options.js');
  const calls: unknown[] = [];
  const fakeQueue = { add: async (...args: unknown[]) => { calls.push(args); return {} as never; } };
  const queue = new BullMqTaskQueue((name) => name === 'monitor-question-bank-materialization'
    ? { queue: fakeQueue as never, jobName: 'materialize', jobOptions: QUESTION_BANK_MATERIALIZATION_JOB_OPTIONS }
    : { queue: fakeQueue as never, jobName: name === 'monitor-documents' ? 'process-document' : 'generate-weekly-simulation' });
  await enqueueQuestionBank(queue, 'run', 2);
  await enqueueWeeklySimulation(queue, 'sim');
  await enqueueDocument(queue, 'doc', 'again');
  assert.deepEqual(calls, [
    ['materialize', { runId: 'run' }, { ...QUESTION_BANK_MATERIALIZATION_JOB_OPTIONS, jobId: 'question-bank-materialization-run-2' }],
    ['generate-weekly-simulation', { simulationId: 'sim' }, { jobId: 'weekly-simulation-sim' }],
    ['process-document', { documentId: 'doc' }, { attempts: 2, backoff: { type: 'exponential', delay: 1000 }, jobId: 'doc_process_again' }],
  ]);
});
