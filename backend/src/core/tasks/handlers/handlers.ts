import { FenceLostError } from '../domain-fence.js';
import { PermanentTaskError, type TaskHandler } from '../task-queue.js';
import { PERMANENT_MESSAGES, isPermanentDocumentError, isRepeatedParserFailure, isPermanentWeeklySimulationError, toPermanentTaskError } from '../permanent-errors.js';

function requiredId(payload: unknown, field: string): string {
  const value = payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'string' || !value.trim()) throw new PermanentTaskError(`${field} obrigatório`);
  return value;
}

type DocumentProcessContext = { jobId?: string; attempt: number; finalAttempt?: boolean; signal?: AbortSignal; fenceToken?: string; onFinalFailure?: (error: unknown) => Promise<unknown> };

/**
 * Serviços com `handlesFinalFailure = true` (DocumentWorkerService) gravam a falha final dentro do próprio fence,
 * via context.onFinalFailure; para os demais o handler grava como antes.
 */
// Não afirma a causa: o parser pode falhar por OCR desligado, arquivo ruim ou erro do job.
const PARSER_EXIT_MESSAGE = 'Não conseguimos extrair o texto deste PDF. Se ele for escaneado (só imagem), envie uma versão com texto selecionável.';
const NO_USABLE_CONTENT_MESSAGE = 'Não encontramos conteúdo aproveitável no documento.';
const GENERIC_FAILURE_MESSAGE = 'Não foi possível processar o documento. Tente novamente ou envie outro arquivo.';

/**
 * Mensagem exibida ao professor. Só texto de negócio conhecido passa; qualquer outro erro (stack, SQL, URL, códigos)
 * vira mensagem genérica. O detalhe completo fica no log do worker.
 */
export function professorFailureMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE') return PARSER_EXIT_MESSAGE;
  if (isRepeatedParserFailure(error)) return PARSER_EXIT_MESSAGE;
  if (error instanceof Error) {
    if (/^Nenhum chunk recuperavel/i.test(error.message)) return NO_USABLE_CONTENT_MESSAGE;
    const business = PERMANENT_MESSAGES.map((re) => error.message.match(re)).find(Boolean);
    if (business) return business[0];
  }
  return GENERIC_FAILURE_MESSAGE;
}

export function createDocumentHandler(service: { process(id: string, context: DocumentProcessContext): Promise<unknown>; handlesFinalFailure?: boolean }, markFailed: (id: string, message: string) => Promise<unknown>): TaskHandler<'monitor-documents'> {
  return async (payload, context) => {
    const id = requiredId(payload, 'documentId');
    const isFinalAttempt = context.maxAttempts !== undefined && context.attempt >= context.maxAttempts;
    const recordFailure = (error: unknown) => markFailed(id, professorFailureMessage(error));
    // Falha permanente grava FAILED já na primeira tentativa; transitória só grava na última (a fila ainda pode reentregar).
    const onFinalFailure = (error: unknown) => (isFinalAttempt || isPermanentDocumentError(error) ? recordFailure(error) : Promise.resolve());
    try {
      context.signal?.throwIfAborted();
      const result = await service.process(id, {
        jobId: context.taskName, attempt: context.attempt, finalAttempt: isFinalAttempt, signal: context.signal, fenceToken: context.fenceToken,
        ...(service.handlesFinalFailure ? { onFinalFailure } : {}),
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
