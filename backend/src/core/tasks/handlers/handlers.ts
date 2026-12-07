import { FenceLostError } from '../domain-fence.js';
import { PermanentTaskError, type TaskHandler } from '../task-queue.js';
import { isPermanentDocumentError, isPermanentWeeklySimulationError, toPermanentTaskError } from '../permanent-errors.js';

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
      const aborted = context.signal?.aborted || error instanceof FenceLostError;
      const permanent = !aborted && isPermanentDocumentError(error);
      if (!service.handlesFinalFailure && !aborted && (isFinalAttempt || permanent)) {
        await recordFailure(error);
      }
      // Erro permanente: o documento já está FAILED (worker ou recordFailure); 2xx para a fila parar de reentregar.
      if (permanent) throw toPermanentTaskError(error);
      throw error;
    }
  };
}

export function createQuestionBankHandler(service: { process(id: string, attempt: number, maxAttempts: number, signal?: AbortSignal, fenceToken?: string): Promise<unknown> }): TaskHandler<'monitor-question-bank-materialization'> {
  return async (payload, context) => { const id = requiredId(payload, 'runId'); context.signal?.throwIfAborted(); const result = await service.process(id, context.attempt, context.maxAttempts ?? 3, context.signal, context.fenceToken); context.signal?.throwIfAborted(); return result; };
}

export function createWeeklySimulationHandler(service: { process(id: string, signal?: AbortSignal, fenceToken?: string): Promise<unknown> }): TaskHandler<'monitor-weekly-simulations'> {
  return async (payload, context) => { const id = requiredId(payload, 'simulationId'); context.signal?.throwIfAborted(); try { return await service.process(id, context.signal, context.fenceToken); } catch (error) {
      // O worker já gravou FAILED; sem produto possível (sem questões aprovadas / simulado inexistente) repetir não muda nada.
      if (!context.signal?.aborted && !(error instanceof FenceLostError) && isPermanentWeeklySimulationError(error)) throw toPermanentTaskError(error, 'weekly_simulation_permanent_failure');
      throw error;
    } };
}
