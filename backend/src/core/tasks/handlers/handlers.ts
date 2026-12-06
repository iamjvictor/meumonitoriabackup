import { FenceLostError } from '../domain-fence.js';
import { PermanentTaskError, type TaskHandler } from '../task-queue.js';

function requiredId(payload: unknown, field: string): string {
  const value = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'string' || !value.trim()) throw new PermanentTaskError(`${field} obrigatório`);
  return value;
}

type DocumentProcessContext = { jobId?: string; attempt: number; signal?: AbortSignal; fenceToken?: string; onFinalFailure?: (error: unknown) => Promise<unknown> };

/**
 * Serviços com `handlesFinalFailure = true` (DocumentWorkerService) gravam a falha final dentro do próprio fence,
 * via context.onFinalFailure; para os demais o handler grava como antes.
 */
export function createDocumentHandler(service: { process(id: string, context: DocumentProcessContext): Promise<unknown>; handlesFinalFailure?: boolean }, markFailed: (id: string, message: string) => Promise<unknown>): TaskHandler<'monitor-documents'> {
  return async (payload, context) => {
    const id = requiredId(payload, 'documentId');
    const isFinalAttempt = context.maxAttempts !== undefined && context.attempt >= context.maxAttempts;
    const recordFailure = (error: unknown) => markFailed(id, error instanceof Error ? error.message : String(error));
    try {
      context.signal?.throwIfAborted();
      const result = await service.process(id, {
        jobId: context.taskName, attempt: context.attempt, signal: context.signal, fenceToken: context.fenceToken,
        ...(service.handlesFinalFailure && isFinalAttempt ? { onFinalFailure: recordFailure } : {}),
      });
      context.signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (!service.handlesFinalFailure && !context.signal?.aborted && !(error instanceof FenceLostError) && isFinalAttempt) {
        await recordFailure(error);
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
