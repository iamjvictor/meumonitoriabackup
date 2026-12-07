import type { FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { AppError } from './app-error.js';
import { logSafeError, type SafeErrorLogEntry } from './safe-error-logger.js';

type FastifyValidationError = Error & { validation?: unknown };
type ErrorReply = { code(statusCode: number): ErrorReply; send(payload: unknown): unknown };
type ResolvedError = { statusCode: number; code: string; message: string };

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
    logSafeError(write, error, { requestId: request.id, method: request.method, url: request.url }, resolved);
    return reply.code(resolved.statusCode).send({
      error: { code: resolved.code, message: resolved.message, details: null },
    });
  };
}
