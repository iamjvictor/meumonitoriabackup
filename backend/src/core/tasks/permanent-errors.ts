import { TOO_MUCH_UNREADABLE_CONTENT_MESSAGE } from '../../worker/services/knowledge-content-recovery.service.js';
import { PermanentTaskError } from './task-queue.js';

/** Códigos de erro (CloudRunJobError / DocChunker*ClientError) que indicam arquivo ou pedido inválido: repetir não resolve. */
const PERMANENT_CODES = new Set([
  'INVALID_PDF', 'FILE_REQUIRED', 'INPUT_TOO_LARGE', 'OUTPUT_TOO_LARGE_OR_INVALID',
  'UNSUPPORTED_FORMAT', 'UNSUPPORTED_MEDIA_TYPE', 'ENCRYPTED_PDF', 'CORRUPT_PDF', 'EMPTY_PDF',
  // Parser saiu com código de erro (exit não zero do próprio processo, não OOM/infra). O ledger registra esse código ao
  // terminar (cloud-run-job-fetch.adapter.ts, ~linha 156) e a nova tentativa relança o mesmo FAILED sem reexecutar
  // (~linha 277: `if (current.status === 'FAILED') throw`), então repetir não muda o resultado.
  // CLOUD_RUN_EXECUTION_FAILED, JOB_FAILED, TIMEOUT e CANCELLED seguem transitórios: podem ser falha de infra.
  'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE',
]);
const TRANSIENT_HTTP = new Set([408, 425, 429]);
/** doc-chunker: só recusas que dependem do arquivo; 401/403/404 indicam credencial/rota/deploy e devem tentar de novo. */
const PERMANENT_CHUNKER_STATUS = new Set([400, 413, 415, 422]);
/** Mensagens de negócio do documento; as únicas que podem ser mostradas ao professor tal como chegam (prefixo). */
export const PERMANENT_MESSAGES: RegExp[] = [
  /^O PDF não possui páginas válidas/i,
  /^Nao foi possivel extrair texto do PDF/i,
  /^Documento não pertence ao monitor esperado/i,
  /^Nenhum chunk recuperavel/i,
  // Livros grandes (frases inteiras, escritas para o professor, sem conteúdo do documento).
  /^Não foi possível processar (?:a|as|a\(s\)) página.*$/i,
  /^Não foi possível processar o livro.*$/i,
  /^O original do livro não está completo.*$/i,
  /^Livros grandes \(acima de 50 MB\) só podem.*$/i,
  /^O processamento de livros grandes está desativado.*$/i,
  // Conversão para PDF (document-pdf-preparation.service.ts).
  /^Este arquivo está protegido por senha\..*$/i,
  /^Não conseguimos abrir este arquivo(?: a tempo)?\..*$/i,
];

// Não afirma a causa: o parser pode falhar por OCR desligado, arquivo ruim ou erro do job.
export const PARSER_EXIT_MESSAGE = 'Não conseguimos extrair o texto deste PDF. Se ele for escaneado (só imagem), envie uma versão com texto selecionável.';
export const NO_USABLE_CONTENT_MESSAGE = 'Não encontramos texto nem imagens para aproveitar neste arquivo. Confira se ele não está em branco e envie outro.';
export const UNREADABLE_FILE_MESSAGE = 'Não conseguimos ler este arquivo. Ele pode estar incompleto ou danificado. Confira se ele abre no seu computador e envie de novo.';

/** Erros internos definitivos que têm uma explicação útil para o professor. */
const EXPLAINED_FAILURES: Array<[RegExp, string]> = [
  [/^Nenhum chunk recuperavel/i, NO_USABLE_CONTENT_MESSAGE],
  [/^O documento não possui texto indexável/i, NO_USABLE_CONTENT_MESSAGE],
  [/^OCR_NO_USABLE_CONTENT\b/, NO_USABLE_CONTENT_MESSAGE],
  [/^Conteúdo não pôde ser recuperado de forma verificável/i, TOO_MUCH_UNREADABLE_CONTENT_MESSAGE],
];

const UNREADABLE_FILE_CODES = new Set(['INVALID_PDF', 'CORRUPT_PDF', 'EMPTY_PDF']);

/** Texto que pode ser mostrado ao professor para um erro conhecido; null quando o erro é interno ou desconhecido. */
export function explainedDocumentFailure(error: Error): string | null {
  const explained = EXPLAINED_FAILURES.find(([pattern]) => pattern.test(error.message))?.[1];
  if (explained) return explained;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && UNREADABLE_FILE_CODES.has(code)) return UNREADABLE_FILE_MESSAGE;
  return PERMANENT_MESSAGES.map((re) => error.message.match(re)).find(Boolean)?.[0] ?? null;
}

/** Texto gravado por versões anteriores. */
const LEGACY_NO_CONTENT_MESSAGE = 'Não encontramos conteúdo aproveitável no documento.';

/** Frases já gravadas em monitor_documents.error_message que a listagem pode repetir sem trocar pelo texto genérico. */
export function isPublicDocumentFailure(message: string): boolean {
  return [PARSER_EXIT_MESSAGE, NO_USABLE_CONTENT_MESSAGE, UNREADABLE_FILE_MESSAGE, TOO_MUCH_UNREADABLE_CONTENT_MESSAGE, LEGACY_NO_CONTENT_MESSAGE].includes(message)
    || PERMANENT_MESSAGES.some((re) => message.match(re)?.[0] === message);
}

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
  // Job do parser reexecutado e terminado com a MESMA falha terminal da execução anterior (ex.: PDF só de imagem com OCR
  // desligado → CLOUD_RUN_EXECUTION_FAILED/JOB_FAILED duas vezes). A 1ª falha (pode ser OOM/infra) segue transitória.
  if (isRepeatedParserFailure(error)) return true;
  if (error.name === 'DocChunkerClientError' || error.name === 'DocChunkerV2ClientError') {
    if (typeof status === 'number' && PERMANENT_CHUNKER_STATUS.has(status)) return true;
  }
  if (error.name === 'CloudRunJobError' && typeof status === 'number' && status >= 400 && status < 500 && !TRANSIENT_HTTP.has(status) && status !== 401 && status !== 403) return true;
  return PERMANENT_MESSAGES.some((re) => re.test(error.message)) || EXPLAINED_FAILURES.some(([re]) => re.test(error.message));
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

/** Falha terminal repetida do parser, no próprio erro ou na cadeia de `cause` (clientes e serviços podem embrulhar). */
export function isRepeatedParserFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    if ((current as { repeatedTerminalFailure?: unknown }).repeatedTerminalFailure === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
