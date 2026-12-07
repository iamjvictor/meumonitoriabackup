import cors from '@fastify/cors';

type CorsOptions = NonNullable<Parameters<typeof cors>[1]>;

function safeOriginForLog(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return 'invalid-origin';
  }
}

export function createCorsOptions(
  isOriginAllowed: (origin: string) => boolean,
  allowedHeaders: string[],
  warn: (message: string, details: { event: string; origin: string }) => void = (message, details) =>
    console.warn(message, details),
): CorsOptions {
  return {
    origin: (origin, callback) => {
      if (!origin || isOriginAllowed(origin)) {
        callback(null, true);
        return;
      }

      warn('Origem CORS recusada', {
        event: 'security.cors_origin_rejected',
        origin: safeOriginForLog(origin),
      });
      callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders,
  };
}
