import type { FastifyRequest } from 'fastify';
import { safeCorsOriginForLog } from '../../config/cors-options.js';
import { safeUrlForLog } from './safe-url.js';

/** Log de entrada de cada requisição (hook onRequest do server.ts). A URL sai sem o token `pt`. */
export function logRequestReceived(request: FastifyRequest, write: (message: string, fields: Record<string, unknown>) => void = console.log) {
  write('Requisicao HTTP recebida', {
    event: 'http.request_received',
    requestId: request.id,
    method: request.method,
    url: safeUrlForLog(request.url),
    origin: request.headers.origin ? safeCorsOriginForLog(request.headers.origin) : undefined,
    accessControlRequestMethod: request.headers['access-control-request-method'],
    hasAuthorization: Boolean(request.headers.authorization),
    hasCookies: Boolean(request.headers.cookie),
  });
}
