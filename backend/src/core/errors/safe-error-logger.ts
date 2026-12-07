import { AppError } from './app-error.js';

export interface SafeErrorLogEntry {
  event: 'http.error';
  requestId: string;
  method: string;
  url: string;
  code: string;
  message: string;
  statusCode: number;
}

function errorField(error: unknown, field: 'code' | 'message' | 'statusCode'): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as Record<string, unknown>)[field];
}

function safeCode(error: unknown): string {
  const raw = error instanceof AppError ? error.code : errorField(error, 'code');
  return typeof raw === 'string' && raw.length > 0
    ? raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100) || 'INTERNAL_SERVER_ERROR'
    : 'INTERNAL_SERVER_ERROR';
}

function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : 'Unknown error';
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[redacted-document]')
    .replace(/\b\d{11}\b/g, '[redacted-number]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(password|token|secret|api[_-]?key|authorization)\s*[:=\s]+\S+/gi, '$1 [redacted]')
    .slice(0, 300);
}

function safeStatusCode(error: unknown): number {
  if (error instanceof AppError) return error.statusCode;
  const statusCode = errorField(error, 'statusCode');
  return typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599
    ? statusCode
    : 500;
}

export function logSafeError(
  write: (entry: SafeErrorLogEntry) => void,
  error: unknown,
  context: { requestId: string; method: string; url: string },
) {
  write({
    event: 'http.error',
    requestId: context.requestId,
    method: context.method,
    url: context.url,
    code: safeCode(error),
    message: safeMessage(error),
    statusCode: safeStatusCode(error),
  });
}
