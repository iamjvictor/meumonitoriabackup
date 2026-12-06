import { PermanentTaskError, type TaskHandler } from '../task-queue.js';

function requiredId(payload: unknown, field: string): string {
  const value = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'string' || !value.trim()) throw new PermanentTaskError(`${field} obrigatório`);
  return value;
}

export function createDocumentHandler(service: { process(id: string, context: { jobId?: string; attempt: number }): Promise<unknown> }, markFailed: (id: string, message: string) => Promise<unknown>): TaskHandler<'monitor-documents'> {
  return async (payload, context) => {
    const id = requiredId(payload, 'documentId');
    try {
      return await service.process(id, { jobId: context.taskName, attempt: context.attempt });
    } catch (error) {
      if (context.maxAttempts !== undefined && context.attempt >= context.maxAttempts) {
        await markFailed(id, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  };
}

export function createQuestionBankHandler(service: { process(id: string, attempt: number, maxAttempts: number): Promise<unknown> }): TaskHandler<'monitor-question-bank-materialization'> {
  return async (payload, context) => service.process(requiredId(payload, 'runId'), context.attempt, context.maxAttempts ?? 3);
}

export function createWeeklySimulationHandler(service: { process(id: string): Promise<unknown> }): TaskHandler<'monitor-weekly-simulations'> {
  return async (payload) => service.process(requiredId(payload, 'simulationId'));
}
