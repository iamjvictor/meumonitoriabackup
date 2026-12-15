/**
 * Renovação transparente da sessão por cookie. O access token (JWT do Supabase) vive pouco e o cookie dele expira junto; o refresh token fica
 * 30 dias em cookie httpOnly. Sem isto, quando o access token vence o aluno cai no meio do estudo (401 → "session=expired").
 *
 * onRequest global, ANTES da autenticação das rotas: se não há cabeçalho Authorization, existe o cookie de refresh e o cookie de acesso falta ou vence em
 * até `skewMs`, troca o refresh token por uma sessão nova, devolve os dois cookies novos e deixa a requisição seguir já com o token novo.
 * - o Supabase rotaciona o refresh token: requisições paralelas com o MESMO refresh token compartilham uma única troca (voo único) e, por 30 s,
 *   as que chegarem com o cookie antigo reaproveitam o resultado (o navegador ainda não aplicou o Set-Cookie);
 * - falha na troca (refresh inválido/expirado/indisponível) não bloqueia nada: a rota responde 401 como antes; falha é lembrada por 60 s para não
 *   martelar o Supabase.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sessionCookieOptions } from '../controllers/session-cookie-options.js';
import { getTokenExpirationMs } from './auth.middleware.js';

export type RefreshedSession = { accessToken: string; refreshToken: string; expiresIn: number };
export type SessionRefresher = (refreshToken: string) => Promise<RefreshedSession | null>;

const SKIP_PATHS = new Set(['/api/v1/auth/login', '/api/v1/auth/logout', '/api/v1/auth/signup', '/api/v1/auth/refresh']);
const REFRESH_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

export function createSessionRefresh(deps: { refresh: SessionRefresher; now?: () => number; skewMs?: number; successTtlMs?: number; failureTtlMs?: number }) {
  const now = deps.now ?? (() => Date.now());
  const skewMs = deps.skewMs ?? 30_000, successTtlMs = deps.successTtlMs ?? 30_000, failureTtlMs = deps.failureTtlMs ?? 60_000;
  const inflight = new Map<string, Promise<RefreshedSession | null>>();
  const recent = new Map<string, { session: RefreshedSession | null; at: number }>();

  async function exchange(refreshToken: string): Promise<RefreshedSession | null> {
    const cached = recent.get(refreshToken);
    if (cached && now() - cached.at < (cached.session ? successTtlMs : failureTtlMs)) return cached.session;
    const running = inflight.get(refreshToken);
    if (running) return running;
    const promise = (async () => {
      try { return await deps.refresh(refreshToken); } catch { return null; }
    })().then((session) => {
      recent.set(refreshToken, { session, at: now() });
      if (recent.size > 5_000) for (const [key, value] of recent) if (now() - value.at > failureTtlMs) recent.delete(key);
      return session;
    }).finally(() => { inflight.delete(refreshToken); });
    inflight.set(refreshToken, promise);
    return promise;
  }

  function setSessionCookies(request: FastifyRequest, reply: FastifyReply, session: RefreshedSession) {
    const options = sessionCookieOptions(request);
    reply.setCookie('mm_access_token', session.accessToken, { httpOnly: true, ...options, maxAge: session.expiresIn });
    reply.setCookie('mm_refresh_token', session.refreshToken, { httpOnly: true, ...options, maxAge: REFRESH_COOKIE_MAX_AGE_SECONDS });
    request.cookies.mm_access_token = session.accessToken;
    request.cookies.mm_refresh_token = session.refreshToken;
  }

  async function sessionRefreshHook(request: FastifyRequest, reply: FastifyReply) {
    if (request.method === 'OPTIONS' || request.headers.authorization) return;
    const path = request.url.split('?')[0] ?? '';
    if (!path.startsWith('/api/v1/') || SKIP_PATHS.has(path)) return;
    const refreshToken = request.cookies?.mm_refresh_token;
    if (!refreshToken) return;
    const accessToken = request.cookies.mm_access_token;
    if (accessToken) {
      const expiresAt = getTokenExpirationMs(accessToken);
      if (expiresAt === null || expiresAt - now() > skewMs) return; // token válido (ou ilegível: deixa a autenticação decidir)
    }
    const session = await exchange(refreshToken);
    if (!session) return;
    setSessionCookies(request, reply, session);
  }

  /** POST /api/v1/auth/refresh: renovação explícita (clientes que guardam o token em localStorage/Authorization e não passam pelo hook). 200 com o token novo ou 401. */
  async function refreshRoute(request: FastifyRequest, reply: FastifyReply) {
    const refreshToken = request.cookies?.mm_refresh_token;
    const session = refreshToken ? await exchange(refreshToken) : null;
    if (!session) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sessão expirada. Entre novamente.' });
    setSessionCookies(request, reply, session);
    return reply.send({ data: { accessToken: session.accessToken, expiresIn: session.expiresIn } });
  }

  return { hook: sessionRefreshHook, refreshRoute };
}

export function createSessionRefreshHook(deps: Parameters<typeof createSessionRefresh>[0]) { return createSessionRefresh(deps).hook; }
