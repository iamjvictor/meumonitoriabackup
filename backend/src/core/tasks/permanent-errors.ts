import { PermanentTaskError } from './task-queue.js';

/** Códigos de erro (CloudRunJobError / DocChunker*ClientError) que indicam arquivo ou pedido inválido: repetir não resolve. */
const PERMANENT_CODES = new Set([
  'INVALID_PDF', 'FILE_REQUIRED', 'INPUT_TOO_LARGE', 'OUTPUT_TOO_LARGE_OR_INVALID',
  'UNSUPPORTED_FORMAT', 'UNSUPPORTED_MEDIA_TYPE', 'ENCRYPTED_PDF', 'CORRUPT_PDF', 'EMPTY_PDF',
  // Job do parser terminou em FAILED no ledger (ex.: PDF só de imagem com OCR desligado). O ledger é idempotente:
  // a nova tentativa reproduz o mesmo FAILED sem executar de novo, então repetir não muda o resultado.
  'CLOUD_RUN_EXECUTION_FAILED', 'JOB_FAILED',
]);
const TRANSIENT_HTTP = new Set([408, 425, 429]);
/** doc-chunker: só recusas que dependem do arquivo; 401/403/404 indicam credencial/rota/deploy e devem tentar de novo. */
const PERMANENT_CHUNKER_STATUS = new Set([400, 413, 415, 422]);
const PERMANENT_MESSAGES: RegExp[] = [
  /^O PDF não possui páginas válidas/i,
  /^Nao foi possivel extrair texto do PDF/i,
  /^Documento não pertence ao monitor esperado/i,
  /^Nenhum chunk recuperavel/i,
];

/**
 * Critério único: erro cuja repetição não pode dar resultado diferente (arquivo inválido/corrompido/formato não suportado,
 * pedido recusado com 4xx definitivo). DB, rede, timeout, 5xx, 408/425/429 e lease ocupado NÃO são permanentes.
 */
export function isPermanentDocumentError(error: unknown): boolean {
  if (error instanceof PermanentTaskError) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  const status = (error as { statusCode?: unknown }).statusCode;
  if (typeof code === 'string' && PERMANENT_CODES.has(code)) return true;
  if (error.name === 'DocChunkerClientError' || error.name === 'DocChunkerV2ClientError') {
    if (typeof status === 'number' && PERMANENT_CHUNKER_STATUS.has(status)) return true;
  }
  if (error.name === 'CloudRunJobError' && typeof status === 'number' && status >= 400 && status < 500 && !TRANSIENT_HTTP.has(status) && status !== 401 && status !== 403) return true;
  return PERMANENT_MESSAGES.some((re) => re.test(error.message));
}

export function toPermanentTaskError(error: unknown, reason = 'document_permanent_failure'): PermanentTaskError {
  if (error instanceof PermanentTaskError) return error;
  return new PermanentTaskError(error instanceof Error ? error.message : String(error), reason);
}

/** Simulado semanal: sem questões aprovadas ou registro inexistente (Prisma P2025) são definitivos. */
export function isPermanentWeeklySimulationError(error: unknown): boolean {
  if (error instanceof PermanentTaskError) return true;
  if (!(error instanceof Error)) return false;
  return error.message === 'NO_APPROVED_QUESTIONS' || (error as { code?: unknown }).code === 'P2025';
}
