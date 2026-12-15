/**
 * Retry curto só para erro transitório (rede, 5xx, timeout de conexão, queda do pooler, resposta vazia ou truncada). Um único retry com espera curta:
 * o objetivo é absorver soluços (ex.: EMAXCONNSESSION, 503 do provedor) sem dobrar a latência de quem falha de verdade.
 */
export const TRANSIENT_RETRY_DELAY_MS = 300;

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'EMAXCONNSESSION', 'EMAXCONNCLIENT', 'XX000',
  'P1001', 'P1002', 'P1008', 'P1017', 'P2024', '53300', '53400', '57P01', '57P02', '57P03', '08000', '08003', '08006', 'MODEL_OUTPUT_TRUNCATED', 'EMPTY_RESPONSE']);
const TRANSIENT_MESSAGE = /connection terminated|connection timeout|timeout exceeded|too many (?:clients|connections)|max(?:imum)? clients|pool|socket hang up|fetch failed|network|temporarily unavailable|server closed the connection|terminating connection/i;

export function errorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const candidate = error as { code?: unknown; status?: unknown; statusCode?: unknown; details?: { statusCode?: unknown } };
  return String(candidate.code ?? candidate.status ?? candidate.statusCode ?? candidate.details?.statusCode ?? '');
}

export function isTransientError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof TypeError) return true; // fetch/rede
  const code = errorCode(error);
  if (code === 'RATE_LIMITED' || code === '429') return false; // 429 do provedor: retry piora o limite
  if (TRANSIENT_CODES.has(code)) return true;
  const details = (error as { details?: { statusCode?: number } }).details;
  const status = Number(details?.statusCode ?? (error as { status?: number }).status ?? (/^\d{3}$/.test(code) ? code : NaN));
  if (status === 429) return false; // 429 do provedor: retry piora o limite
  if (status >= 500 && status <= 599) return true;
  if (code === 'PROVIDER_ERROR' && !(status >= 400 && status < 500)) return true;
  return error instanceof Error && TRANSIENT_MESSAGE.test(error.message);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Executa `fn`; se falhar com erro transitório, espera `delayMs` e tenta mais UMA vez (a segunda tentativa recebe o erro anterior). Erro permanente sobe direto. */
export async function withTransientRetry<T>(fn: (previousError: unknown | null) => Promise<T>, options: { delayMs?: number; onRetry?: (error: unknown) => void; wait?: (ms: number) => Promise<void> } = {}): Promise<T> {
  try { return await fn(null); } catch (error) {
    if (!isTransientError(error)) throw error;
    options.onRetry?.(error);
    await (options.wait ?? sleep)(options.delayMs ?? TRANSIENT_RETRY_DELAY_MS);
    return fn(error);
  }
}

/** Resumo seguro do erro para log: tipo, código e mensagem curta sem UUID, e-mail, números longos nem a consulta (o Prisma pode repetir o SQL; ficamos só com o 'Message' do banco). */
export function sanitizeErrorForLog(error: unknown): { errorType: string; errorCode: string; errorMessage: string } {
  const errorType = error instanceof Error ? error.name : typeof error;
  let message = error instanceof Error ? error.message : String(error ?? '');
  const prisma = /Code: `([^`]*)`\.\s*Message: `([^`]*)`/.exec(message);
  if (prisma) message = `${prisma[1]}: ${prisma[2]}`;
  else message = (message.split('\n')[0] ?? '').slice(0, 300);
  message = message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/\b\d{6,}\b/g, '<n>')
    .replace(/(["'`])(?:(?!\1).){25,}\1/g, '<texto>')
    .slice(0, 160);
  return { errorType, errorCode: errorCode(error) || (prisma?.[1] ?? ''), errorMessage: message };
}
