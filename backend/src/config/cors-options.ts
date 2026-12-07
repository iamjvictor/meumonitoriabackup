import cors from '@fastify/cors';
import type { FastifyReply, FastifyRequest } from 'fastify';

type CorsOptions = NonNullable<Parameters<typeof cors>[1]>;
type CorsWarning = (message: string, details: { event: string; origin: string }) => void;

export function safeCorsOriginForLog(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return 'invalid-origin';
  }
}

export function createCorsOriginGuard(
  isOriginAllowed: (origin: string) => boolean,
  warn: CorsWarning = (message, details) => console.warn(message, details),
  now: () => number = Date.now,
) {
  const lastWarningByOrigin = new Map<string, number>();

  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const origin = request.headers.origin;
    if (!origin || isOriginAllowed(origin)) return;

    const safeOrigin = safeCorsOriginForLog(origin);
    const currentTime = now();
    const previousWarningAt = lastWarningByOrigin.get(safeOrigin);
    if (previousWarningAt === undefined || currentTime - previousWarningAt >= 60_000) {
      if (lastWarningByOrigin.size >= 1_000) {
        for (const [key, warningAt] of lastWarningByOrigin) {
          if (currentTime - warningAt >= 60_000) lastWarningByOrigin.delete(key);
        }
        if (lastWarningByOrigin.size >= 1_000) lastWarningByOrigin.clear();
      }
      lastWarningByOrigin.set(safeOrigin, currentTime);
      warn('Origem CORS recusada', {
        event: 'security.cors_origin_rejected',
        origin: safeOrigin,
      });
    }

    reply.code(403).send({
      error: {
        code: 'CORS_ORIGIN_NOT_ALLOWED',
        message: 'Origem não permitida.',
        details: null,
      },
    });
  };
}

export function createCorsOptions(isOriginAllowed: (origin: string) => boolean, allowedHeaders: string[]): CorsOptions {
  return {
    origin: (origin, callback) => {
      callback(null, !origin || isOriginAllowed(origin));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders,
  };
}
