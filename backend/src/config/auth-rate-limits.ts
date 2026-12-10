import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';

const WINDOW = '15 minutes';

export function normalizeEmailForRateLimit(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length > 0 && email.length <= 254 ? email : null;
}

// Chave IP + e-mail (hash, nunca o e-mail em claro): alunos diferentes atras do mesmo NAT
// (escola/rede) nao disputam o mesmo contador; tentativas contra UMA conta continuam limitadas.
// Corpo ausente/invalido cai numa chave so de IP, separada das contas reais.
export function loginRateLimitKey(request: Pick<FastifyRequest, 'ip' | 'body'>): string {
  const body = request.body && typeof request.body === 'object' ? (request.body as { email?: unknown }) : undefined;
  const email = normalizeEmailForRateLimit(body?.email);
  if (!email) return `login:ip:${request.ip}`;
  return `login:${request.ip}:${createHash('sha256').update(email).digest('hex').slice(0, 32)}`;
}

// hook preHandler: o corpo so esta parseado depois do onRequest.
export const loginRateLimit = { max: 10, timeWindow: WINDOW, hook: 'preHandler' as const, keyGenerator: loginRateLimitKey };
// Cadastro e convites sao usados por turmas inteiras atras do mesmo IP; tetos por IP maiores.
export const signupRateLimit = { max: 20, timeWindow: WINDOW };
export const sponsoredInvitationClaimRateLimit = { max: 30, timeWindow: WINDOW };
