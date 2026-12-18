import type { FastifyRequest } from 'fastify';
import { safeUrlForLog } from '../logging/safe-url.js';
import { ZodError } from 'zod';
import { AppError } from './app-error.js';
import { logSafeError, type SafeErrorLogEntry } from './safe-error-logger.js';

type FastifyValidationError = Error & { validation?: unknown };
type ErrorReply = { code(statusCode: number): ErrorReply; send(payload: unknown): unknown; header?(name: string, value: string | number): ErrorReply; getHeader?(name: string): unknown };
type ResolvedError = { statusCode: number; code: string; message: string; retryAfterSeconds?: number };

export const RATE_LIMITED_MESSAGE = 'Muitas tentativas. Tente novamente em alguns minutos.';

function isRateLimitError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { statusCode?: unknown }).statusCode === 429;
}

// @fastify/rate-limit expoe o tempo restante (ms) em `ttl` quando o erro vem do plugin.
function rateLimitRetryAfterSeconds(error: unknown): number | undefined {
  const ttl = (error as { ttl?: unknown }).ttl;
  return typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0 ? Math.ceil(ttl / 1000) : undefined;
}

function isFastifyValidationError(error: unknown): error is FastifyValidationError {
  return error instanceof Error && Array.isArray((error as FastifyValidationError).validation);
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

const legacyStatusByCode: Record<string, number> = {
  UNAUTHENTICATED: 401, FORBIDDEN: 403, STUDENT_NOT_FOUND: 404, PURCHASE_NOT_FOUND: 404,
  MONITOR_NOT_FOUND: 404, SUBSCRIPTION_NOT_FOUND: 404, VALIDATION_ERROR: 422,
  IDEMPOTENCY_KEY_REQUIRED: 422, INVALID_CHECKOUT_SESSION: 422, SESSION_EXPIRED: 422,
  IDEMPOTENCY_KEY_REUSED: 409, ACTIVE_SUBSCRIPTION: 409, PURCHASE_NOT_PENDING: 409,
  PURCHASE_ALREADY_PAID: 409, AMOUNT_MISMATCH: 409, CURRENCY_MISMATCH: 409,
};

function resolveError(error: unknown): ResolvedError {
  if (error instanceof AppError) {
    return { statusCode: error.statusCode, code: error.code, message: error.publicMessage };
  }

  if (isRateLimitError(error)) {
    return { statusCode: 429, code: 'RATE_LIMITED', message: RATE_LIMITED_MESSAGE, retryAfterSeconds: rateLimitRetryAfterSeconds(error) };
  }

  if (error instanceof ZodError || isFastifyValidationError(error)) {
    return { statusCode: 422, code: 'VALIDATION_ERROR', message: 'Dados de entrada inválidos.' };
  }

  if (getErrorCode(error) === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
    return {
      statusCode: 400,
      code: 'EMPTY_JSON_BODY',
      message: 'O corpo JSON está vazio. Remova o Content-Type ou envie um JSON válido.',
    };
  }

  if (error instanceof Error && legacyStatusByCode[error.message]) {
    const code = error.message;
    return { statusCode: legacyStatusByCode[code]!, code, message: 'Não foi possível processar a solicitação.' };
  }

  return { statusCode: 500, code: 'INTERNAL_SERVER_ERROR', message: 'Erro interno do servidor.' };
}

export function createErrorHandler(write: (entry: SafeErrorLogEntry) => void = (entry) => console.error(entry)) {
  return function errorHandler(error: unknown, request: Pick<FastifyRequest, 'id' | 'method' | 'url'>, reply: ErrorReply) {
    const resolved = resolveError(error);
    logSafeError(write, error, { requestId: request.id, method: request.method, url: safeUrlForLog(request.url) }, resolved);
    if (resolved.statusCode === 429 && resolved.retryAfterSeconds && reply.header && !reply.getHeader?.('retry-after')) {
      reply.header('retry-after', resolved.retryAfterSeconds);
    }
    const details = error instanceof AppError && error.publicFieldErrors ? { fieldErrors: error.publicFieldErrors } : null;
    return reply.code(resolved.statusCode).send({
      error: { code: resolved.code, message: resolved.message, details },
    });
  };
}
