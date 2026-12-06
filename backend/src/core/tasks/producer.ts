import type { TaskQueue } from './task-queue.js';
import { questionBankMaterializationJobId } from '../../queues/question-bank-materialization.queue-options.js';

export function enqueueDocument(queue: TaskQueue, documentId: string, generation?: string) {
  return queue.enqueue('monitor-documents', { documentId }, { idempotencyKey: `${documentId}:process${generation ? `:${generation}` : ''}`, ...(generation ? { bullmqJobOptions: { attempts: 2, backoff: { type: 'exponential' as const, delay: 1000 } } } : {}) });
}
export function enqueueQuestionBank(queue: TaskQueue, runId: string, generation = 0) {
  return queue.enqueue('monitor-question-bank-materialization', { runId }, { idempotencyKey: questionBankMaterializationJobId(runId, generation) });
}
export function enqueueWeeklySimulation(queue: TaskQueue, simulationId: string) {
  return queue.enqueue('monitor-weekly-simulations', { simulationId }, { idempotencyKey: `weekly-simulation-${simulationId}` });
}
