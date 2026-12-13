import { redactPlaybackToken } from '../../modules/video-courses/services/playback-token.js';
import { AppError } from './app-error.js';

export interface SafeErrorLogEntry {
  event: 'http.error';
  requestId: string;
  method: string;
  url: string;
  code: string;
  name: string;
  message?: string;
  statusCode: number;
}

type ErrorResponse = { code: string; message: string; statusCode: number };

function errorField(error: unknown, field: 'code' | 'name'): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as Record<string, unknown>)[field];
}

function sanitizeCode(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  return value.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100) || fallback;
}

function sanitizeName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return 'UnknownError';
  return value.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) || 'UnknownError';
}

function sanitizeMessage(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[redacted-document]')
    .replace(/\b\d{11}\b/g, '[redacted-number]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(password|token|secret|api[_-]?key|authorization)\s*[:=\s]+\S+/gi, '$1 [redacted]')
    .slice(0, 300);
}

export function logSafeError(
  write: (entry: SafeErrorLogEntry) => void,
  error: unknown,
  context: { requestId: string; method: string; url: string },
  response: ErrorResponse,
) {
  const rawCode = error instanceof AppError ? error.code : errorField(error, 'code');
  const name = error instanceof Error ? error.name : errorField(error, 'name');
  const rawSafeMessage = error instanceof AppError
    ? error.publicMessage
    : rawCode === 'FST_ERR_CTP_EMPTY_JSON_BODY' && error instanceof Error
      ? error.message
      : undefined;

  write({
    event: 'http.error',
    requestId: context.requestId,
    method: context.method,
    url: redactPlaybackToken(context.url),
    code: sanitizeCode(rawCode, response.code),
    name: sanitizeName(name),
    ...(rawSafeMessage === undefined ? {} : { message: sanitizeMessage(rawSafeMessage) }),
    statusCode: response.statusCode,
  });
}
