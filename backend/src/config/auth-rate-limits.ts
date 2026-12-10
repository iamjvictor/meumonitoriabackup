import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

// Valores finais (auth-rate-limits):
//  - login por IP + e-mail: 10 / 15 min (chave com hash do e-mail)
//  - login teto por IP (todas as contas): 200 / 15 min, 429 RATE_LIMITED; barra credential stuffing
//    de um unico IP e ainda comporta uma escola atras do mesmo NAT
//  - cadastro (/signup) por IP: 20 / 15 min
//  - convites patrocinados (resolve/activate/redeem) por IP: 30 / 30 min (original: 5 / 30 min)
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
// Teto por IP so do login, independente do contador por conta. Registrado como onRequest extra
// da rota; o @fastify/rate-limit roda UM limitador por request (flag rateLimitRan), por isso usamos
// createRateLimit (checagem manual) em vez de um segundo hook. Chave com prefixo proprio.
export const loginIpCeilingRateLimit = {
  max: 200,
  timeWindow: WINDOW,
  keyGenerator: (request: Pick<FastifyRequest, 'ip'>) => `login:ip-ceiling:${request.ip}`,
};
export const signupRateLimit = { max: 20, timeWindow: WINDOW };
export const sponsoredInvitationClaimRateLimit = { max: 30, timeWindow: '30 minutes' };

export function createLoginIpCeilingHook(app: FastifyInstance) {
  const check = (app as unknown as {
    createRateLimit(options: typeof loginIpCeilingRateLimit): (request: FastifyRequest) => Promise<{ isExceeded?: boolean; ttl: number }>;
  }).createRateLimit(loginIpCeilingRateLimit);
  return async function loginIpCeilingHook(request: FastifyRequest) {
    const result = await check(request);
    if (result.isExceeded) throw Object.assign(new Error('Rate limit exceeded'), { statusCode: 429, ttl: result.ttl });
  };
}
