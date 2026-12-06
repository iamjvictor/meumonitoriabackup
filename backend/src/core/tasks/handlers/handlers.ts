import { FenceLostError } from '../domain-fence.js';
import { PermanentTaskError, type TaskHandler } from '../task-queue.js';

function requiredId(payload: unknown, field: string): string {
  const value = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'string' || !value.trim()) throw new PermanentTaskError(`${field} obrigatório`);
  return value;
}

export function createDocumentHandler(service: { process(id: string, context: { jobId?: string; attempt: number; signal?: AbortSignal; fenceToken?: string }): Promise<unknown> }, markFailed: (id: string, message: string) => Promise<unknown>): TaskHandler<'monitor-documents'> {
  return async (payload, context) => {
    const id = requiredId(payload, 'documentId');
    try {
      context.signal?.throwIfAborted();
      const result = await service.process(id, { jobId: context.taskName, attempt: context.attempt, signal: context.signal, fenceToken: context.fenceToken });
      context.signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (!context.signal?.aborted && !(error instanceof FenceLostError) && context.maxAttempts !== undefined && context.attempt >= context.maxAttempts) {
        await markFailed(id, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  };
}

export function createQuestionBankHandler(service: { process(id: string, attempt: number, maxAttempts: number, signal?: AbortSignal, fenceToken?: string): Promise<unknown> }): TaskHandler<'monitor-question-bank-materialization'> {
  return async (payload, context) => { const id = requiredId(payload, 'runId'); context.signal?.throwIfAborted(); const result = await service.process(id, context.attempt, context.maxAttempts ?? 3, context.signal, context.fenceToken); context.signal?.throwIfAborted(); return result; };
}

export function createWeeklySimulationHandler(service: { process(id: string, signal?: AbortSignal, fenceToken?: string): Promise<unknown> }): TaskHandler<'monitor-weekly-simulations'> {
  return async (payload, context) => { const id = requiredId(payload, 'simulationId'); context.signal?.throwIfAborted(); return service.process(id, context.signal, context.fenceToken); };
}
