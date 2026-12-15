import type { FastifyRequest } from 'fastify';
import { safeUrlForLog } from '../core/logging/safe-url.js';
import { supabaseAuth } from '../lib/supabase.js';
import { AppError } from '../core/errors/app-error.js';
import { SESSION_REPLACED_CODE, SESSION_REPLACED_MESSAGE, studentSessionGuard } from '../core/session/student-active-session.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: { id: string; email?: string; emailVerified: boolean; fullName?: string; whatsapp?: string; role?: string } | null;
  }
}

interface CachedUserSession {
  user: { id: string; email?: string; emailVerified: boolean; fullName?: string; whatsapp?: string; role?: string };
  expiresAt: number;
}

const sessionCache = new Map<string, CachedUserSession>();

export function getTokenExpirationMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payloadSegment = parts[1];
    if (!payloadSegment) return null;
    const payloadJson = Buffer.from(payloadSegment, 'base64url').toString('utf-8');
    const payload = JSON.parse(payloadJson) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

// Cleanup expired cache items every 5 minutes
const sessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessionCache.entries()) {
    if (session.expiresAt <= now) {
      sessionCache.delete(token);
    }
  }
}, 5 * 60 * 1000);
sessionCleanupTimer.unref();

export function getRequestAccessToken(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  return authorization?.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length).trim()
    : request.cookies?.mm_access_token;
}

const replacedRequests = new WeakSet<object>();
/** A renovação por cookie descobriu que a sessão foi substituída: a autenticação desta requisição responde SESSION_REPLACED (e não "sessão ausente"). */
export function markSessionReplaced(request: FastifyRequest) { replacedRequests.add(request); }

export function evictCachedSession(accessToken: string) {
  sessionCache.delete(accessToken);
}

export async function authMiddleware(request: FastifyRequest) {
  if (request.method === 'OPTIONS') {
    return;
  }

  const authorization = request.headers.authorization;
  const cookieAccessToken = request.cookies.mm_access_token;
  const accessToken = getRequestAccessToken(request);

  if (!accessToken && replacedRequests.has(request)) {
    throw new AppError({ code: SESSION_REPLACED_CODE, statusCode: 401, publicMessage: SESSION_REPLACED_MESSAGE });
  }

  if (!accessToken) {
    console.log('Sessao nao enviada', { event: 'auth.session_missing', requestId: request.id, url: safeUrlForLog(request.url) });
    throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessao de usuario obrigatoria.' });
  }

  // Fast path: check in-memory cache
  const now = Date.now();
  const cached = sessionCache.get(accessToken);
  if (cached) {
    if (cached.expiresAt > now) {
      await enforceSingleStudentSession(accessToken, cached.user.role);
      request.user = cached.user;
      return;
    }
    sessionCache.delete(accessToken);
  }

  console.log('Verificando sessao com Supabase', {
    event: 'auth.session_check',
    requestId: request.id,
    hasAuthorizationHeader: Boolean(authorization),
    hasAccessTokenCookie: Boolean(cookieAccessToken),
  });

  const { data, error } = await supabaseAuth.auth.getUser(accessToken);

  if (error || !data.user) {
    sessionCache.delete(accessToken);
    // Sessão única do aluno: o login novo revoga as outras sessões no Supabase, então o token derrubado falha AQUI (antes do guard).
    // Enquanto o JWT não vence, toda chamada dele responde SESSION_REPLACED (não só a primeira), para a tela mostrar o aviso certo.
    if (await studentSessionGuard()?.wasReplaced(accessToken)) {
      throw new AppError({ code: SESSION_REPLACED_CODE, statusCode: 401, publicMessage: SESSION_REPLACED_MESSAGE });
    }
    console.log('Sessao invalida ou expirada', { event: 'auth.session_invalid', requestId: request.id, providerMessage: error?.message });
    throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessao invalida ou expirada.' });
  }

  const userObj = mapAuthenticatedUser(data.user);

  // Cache duration: 60s max, or up to the exact JWT expiration timestamp (whichever comes first)
  const tokenExpMs = getTokenExpirationMs(accessToken);
  const maxCacheDurationMs = 60 * 1000;
  const expiresAt = tokenExpMs
    ? Math.min(now + maxCacheDurationMs, tokenExpMs)
    : now + maxCacheDurationMs;

  if (expiresAt > now) {
    sessionCache.set(accessToken, { user: userObj, expiresAt });
  }

  await enforceSingleStudentSession(accessToken, userObj.role);
  request.user = userObj;
  console.log('Sessao validada', { event: 'auth.session_validated', requestId: request.id, userId: data.user.id });
}

/**
 * Sessão única do aluno (R2): roda em TODA rota com authMiddleware, inclusive no atalho do cache de 60 s. O papel vem do Supabase (app_metadata,
 * servidor), nunca do cliente; professor/admin passam direto. Redis fora → fail-open dentro do guard.
 */
async function enforceSingleStudentSession(accessToken: string, role: string | undefined) {
  const guard = studentSessionGuard();
  if (!guard) return;
  const { allowed } = await guard.check(accessToken, role ?? null);
  if (allowed) return;
  sessionCache.delete(accessToken);
  throw new AppError({ code: SESSION_REPLACED_CODE, statusCode: 401, publicMessage: SESSION_REPLACED_MESSAGE });
}

export function mapAuthenticatedUser(user: { id: string; email?: string; email_confirmed_at?: string | null; user_metadata?: Record<string, unknown>; app_metadata?: Record<string, unknown> }) {
  const userMetadata = user.user_metadata ?? {};
  const appMetadata = user.app_metadata ?? {};
  return {
    id: user.id,
    ...(user.email ? { email: user.email } : {}),
    emailVerified: Boolean(user.email_confirmed_at),
    fullName: firstString(userMetadata.full_name, userMetadata.fullName, userMetadata.name),
    whatsapp: firstString(userMetadata.whatsapp),
    role: firstString(appMetadata.role),
  };
}

function firstString(...values: unknown[]) { return values.find((value): value is string => typeof value === 'string'); }
