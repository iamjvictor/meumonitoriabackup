/**
 * Renovação transparente da sessão por cookie. O access token (JWT do Supabase) vive pouco e o cookie dele expira junto; o refresh token fica
 * 30 dias em cookie httpOnly. Sem isto, quando o access token vence o aluno cai no meio do estudo (401 → "session=expired").
 *
 * onRequest global, ANTES da autenticação das rotas: se não há cabeçalho Authorization, existe o cookie de refresh e o cookie de acesso falta ou vence em
 * até `skewMs`, troca o refresh token por uma sessão nova, devolve os dois cookies novos e deixa a requisição seguir já com o token novo.
 *
 * Proteções (cada uma tem teste):
 * - ORDEM: hooks de aplicação rodam antes do rate limit global por rota; por isso o hook tem o próprio limite de trocas por IP e um disjuntor global,
 *   e só chama o Supabase com refresh token de formato válido. A rota POST /auth/refresh usa o rate limit do plugin (registrado antes dela).
 * - ORIGEM: front (www.meumonitoria.com.br) e API (run.app) são sites diferentes, então o cookie é SameSite=None. Para a renovação não virar CSRF/
 *   amplificador, o hook só renova com Sec-Fetch-Site same-origin/same-site OU Origin permitida; a rota /auth/refresh exige Origin permitida.
 * - CACHE: chave = sha256 do refresh token (o token cru nunca fica em memória de cache nem em log), LRU com teto fixo e TTL de 10 s (= intervalo de
 *   reuso do Supabase; acima disso seria repetir token já rotacionado). `invalidate` no logout apaga a entrada e a sessão derivada dela.
 *   O cache é por processo: com mais de uma réplica (hoje maxScale=1) mover para Redis com a mesma chave hasheada.
 * - falha na troca (refresh inválido/expirado/indisponível) não bloqueia nada: a rota responde 401 como antes; falha é lembrada por 60 s.
 */
import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sessionCookieOptions } from '../controllers/session-cookie-options.js';
import { getRequestAccessToken, getTokenExpirationMs, markSessionReplaced } from './auth.middleware.js';
import { SESSION_REPLACED_CODE, SESSION_REPLACED_MESSAGE } from '../core/session/student-active-session.js';

export type RefreshedSession = { accessToken: string; refreshToken: string; expiresIn: number };
export type SessionRefresher = (refreshToken: string) => Promise<RefreshedSession | null>;
type LogFn = (message: string, details: Record<string, unknown>) => void;

const SKIP_PATHS = new Set(['/api/v1/auth/login', '/api/v1/auth/logout', '/api/v1/auth/signup', '/api/v1/auth/refresh']);
const REFRESH_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const REFRESH_TOKEN_FORMAT = /^[A-Za-z0-9._~+/=-]{8,512}$/;

export const hashRefreshToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const isRefreshTokenFormatValid = (token: unknown): token is string => typeof token === 'string' && REFRESH_TOKEN_FORMAT.test(token);

type Entry = { session: RefreshedSession | null; at: number; derivedHash: string | null; unavailable?: boolean };
const instances = new Set<{ invalidate: (refreshToken: string) => void }>();

/** Chamar no logout: esquece a troca em cache desse refresh token (e a sessão derivada dele) em todas as instâncias do processo. */
export function invalidateRefreshSessionCache(refreshToken: string | undefined | null) {
  if (!refreshToken) return;
  for (const instance of instances) instance.invalidate(refreshToken);
}

export function createSessionRefresh(deps: {
  refresh: SessionRefresher; now?: () => number; skewMs?: number; successTtlMs?: number; failureTtlMs?: number; unavailableTtlMs?: number;
  isOriginAllowed?: (origin: string) => boolean; log?: LogFn; cacheMax?: number;
  ipExchangeLimit?: { max: number; windowMs: number }; breaker?: { failures: number; windowMs: number; openMs: number };
  /** Sessão única do aluno (R3): recebe o access token NOVO; false = sessão substituída por outro login (refresh recusado, cookies limpos). */
  checkSession?: (accessToken: string) => Promise<boolean>;
  /** Sessão única do aluno: o Supabase recusou o refresh; o access token antigo (ainda válido) é de sessão derrubada por login novo? */
  isReplacedSession?: (accessToken: string) => Promise<boolean>;
}) {
  const now = deps.now ?? (() => Date.now());
  const skewMs = deps.skewMs ?? 30_000, failureTtlMs = deps.failureTtlMs ?? 60_000, unavailableTtlMs = deps.unavailableTtlMs ?? 5_000;
  const successTtlMs = Math.min(deps.successTtlMs ?? 10_000, 10_000); // nunca acima do intervalo de reuso do Supabase
  const cacheMax = deps.cacheMax ?? 1_000;
  const ipLimit = deps.ipExchangeLimit ?? { max: 10, windowMs: 60_000 };
  const breakerConfig = deps.breaker ?? { failures: 30, windowMs: 60_000, openMs: 30_000 };
  const isOriginAllowed = deps.isOriginAllowed ?? (() => false);
  const log: LogFn = deps.log ?? ((message, details) => console.warn(message, details));
  const inflight = new Map<string, Promise<RefreshedSession | null>>();
  const recent = new Map<string, Entry>(); // ordem de inserção = LRU (get refaz a posição)
  const ipHits = new Map<string, { count: number; resetAt: number }>();
  let failureTimes: number[] = [];
  let breakerOpenUntil = 0;

  const ttlOf = (entry: Entry) => (entry.session ? successTtlMs : entry.unavailable ? unavailableTtlMs : failureTtlMs);
  const invalidated = new Map<string, number>(); // hashes encerrados no logout: troca em voo que termina depois não volta ao cache
  const INVALIDATED_MEMORY_MS = 60_000;
  const wasInvalidated = (hash: string) => { const at = invalidated.get(hash); if (at === undefined) return false; if (now() - at >= INVALIDATED_MEMORY_MS) { invalidated.delete(hash); return false; } return true; };
  function cacheGet(key: string): Entry | undefined {
    const entry = recent.get(key);
    if (!entry) return undefined;
    if (now() - entry.at >= ttlOf(entry)) { recent.delete(key); return undefined; }
    recent.delete(key); recent.set(key, entry);
    return entry;
  }
  function cacheSet(key: string, entry: Entry) {
    recent.delete(key); recent.set(key, entry);
    while (recent.size > cacheMax) { const oldest = recent.keys().next().value; if (oldest === undefined) break; recent.delete(oldest); }
  }
  function ipAllowed(ip: string): boolean {
    const current = now();
    if (ipHits.size > 10_000) for (const [key, hit] of ipHits) if (hit.resetAt <= current) ipHits.delete(key);
    if (ipHits.size > 10_000) ipHits.clear();
    const hit = ipHits.get(ip);
    if (!hit || hit.resetAt <= current) { ipHits.set(ip, { count: 1, resetAt: current + ipLimit.windowMs }); return true; }
    hit.count += 1;
    return hit.count <= ipLimit.max;
  }
  function recordFailure() {
    const current = now();
    failureTimes = failureTimes.filter((time) => current - time < breakerConfig.windowMs); failureTimes.push(current);
    if (failureTimes.length >= breakerConfig.failures && breakerOpenUntil <= current) {
      breakerOpenUntil = current + breakerConfig.openMs; failureTimes = [];
      log('Disjuntor da renovação de sessão aberto', { event: 'auth.session_refresh_breaker_open', openMs: breakerConfig.openMs });
    }
  }
  const errorCode = (error: unknown) => { const e = error as { code?: unknown; name?: unknown } | null; return typeof e?.code === 'string' || typeof e?.code === 'number' ? String(e.code) : typeof e?.name === 'string' ? e.name : 'UNKNOWN'; };

  /** Retorna a sessão nova, ou null (sem chamar o Supabase quando: IP acima do limite, disjuntor aberto). Só o chamador valida formato/origem. */
  async function exchange(refreshToken: string, ip: string): Promise<RefreshedSession | null> {
    const key = hashRefreshToken(refreshToken);
    const cached = cacheGet(key);
    if (cached) return cached.session;
    const running = inflight.get(key);
    if (running) return running;
    if (now() < breakerOpenUntil) return null;
    if (!ipAllowed(ip)) { log('Limite de trocas por IP excedido', { event: 'auth.session_refresh_ip_limited' }); return null; }
    const promise = (async (): Promise<{ session: RefreshedSession | null; unavailable: boolean }> => {
      try {
        const session = await deps.refresh(refreshToken);
        // token RECUSADO (null) não conta no disjuntor: ele mede a saúde do Supabase, e token inválido é entrada do usuário (já limitada por IP)
        if (!session) log('Renovação de sessão recusada', { event: 'auth.session_refresh_failed', code: 'REFRESH_REJECTED', tokenHash: key.slice(0, 12) });
        return { session, unavailable: false };
      } catch (error) {
        recordFailure(); log('Renovação de sessão falhou', { event: 'auth.session_refresh_failed', code: errorCode(error), tokenHash: key.slice(0, 12) });
        return { session: null, unavailable: true };
      }
    })().then(({ session, unavailable }) => {
      const derivedHash = session ? hashRefreshToken(session.refreshToken) : null;
      if (!(wasInvalidated(key) || (derivedHash && wasInvalidated(derivedHash)))) cacheSet(key, { session, at: now(), derivedHash, unavailable });
      return session;
    }).finally(() => { if (inflight.get(key) === promise) inflight.delete(key); });
    inflight.set(key, promise);
    return promise;
  }

  function invalidate(refreshToken: string) {
    const key = hashRefreshToken(refreshToken);
    invalidated.set(key, now()); inflight.delete(key);
    if (invalidated.size > 1_000) for (const [hash, at] of invalidated) if (now() - at >= INVALIDATED_MEMORY_MS) invalidated.delete(hash);
    recent.delete(key);
    for (const [entryKey, entry] of recent) if (entry.derivedHash === key) recent.delete(entryKey);
  }
  instances.add({ invalidate });

  /** Origem confiável para renovar: mesmo site (Sec-Fetch-Site) ou Origin na lista do CORS. */
  function isTrustedRequest(request: FastifyRequest): boolean {
    const site = request.headers['sec-fetch-site'];
    if (site === 'same-origin' || site === 'same-site') return true;
    const origin = request.headers.origin;
    return typeof origin === 'string' && origin !== '' && isOriginAllowed(origin);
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
    if (!isRefreshTokenFormatValid(refreshToken)) return;
    const accessToken = request.cookies.mm_access_token;
    if (accessToken) {
      const expiresAt = getTokenExpirationMs(accessToken);
      if (expiresAt === null || expiresAt - now() > skewMs) return; // token válido (ou ilegível: deixa a autenticação decidir)
    }
    if (!isTrustedRequest(request)) return;
    const session = await exchange(refreshToken, request.ip);
    if (!session) return;
    if (deps.checkSession && !(await deps.checkSession(session.accessToken))) {
      // Sessão derrubada por login em outro aparelho: não renova, limpa os cookies e deixa a rota protegida responder SESSION_REPLACED.
      clearSessionCookies(request, reply, refreshToken);
      markSessionReplaced(request);
      return;
    }
    setSessionCookies(request, reply, session);
  }

  function clearSessionCookies(request: FastifyRequest, reply: FastifyReply, refreshToken: string) {
    const options = { ...sessionCookieOptions(request), httpOnly: true };
    reply.clearCookie('mm_access_token', options);
    reply.clearCookie('mm_refresh_token', options);
    delete request.cookies.mm_access_token;
    delete request.cookies.mm_refresh_token;
    invalidate(refreshToken);
  }

  /** POST /api/v1/auth/refresh: renovação explícita (clientes com token em localStorage/Authorization). Exige Origin permitida. 200, 401 ou 403. */
  async function refreshRoute(request: FastifyRequest, reply: FastifyReply) {
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !origin || !isOriginAllowed(origin)) {
      return reply.code(403).send({ error: 'ORIGIN_NOT_ALLOWED', message: 'Origem não permitida.' });
    }
    const refreshToken = request.cookies?.mm_refresh_token;
    const session = isRefreshTokenFormatValid(refreshToken) ? await exchange(refreshToken, request.ip) : null;
    if (!session) {
      // Refresh recusado porque o login em outro aparelho revogou esta sessão: responde SESSION_REPLACED enquanto o JWT antigo não vence.
      const oldAccessToken = getRequestAccessToken(request);
      if (oldAccessToken && deps.isReplacedSession && (await deps.isReplacedSession(oldAccessToken))) {
        if (isRefreshTokenFormatValid(refreshToken)) clearSessionCookies(request, reply, refreshToken);
        return reply.code(401).send({ error: SESSION_REPLACED_CODE, code: SESSION_REPLACED_CODE, message: SESSION_REPLACED_MESSAGE });
      }
      return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sessão expirada. Entre novamente.' });
    }
    if (deps.checkSession && !(await deps.checkSession(session.accessToken))) {
      clearSessionCookies(request, reply, refreshToken!);
      return reply.code(401).send({ error: SESSION_REPLACED_CODE, code: SESSION_REPLACED_CODE, message: SESSION_REPLACED_MESSAGE });
    }
    setSessionCookies(request, reply, session);
    return reply.send({ data: { accessToken: session.accessToken, expiresIn: session.expiresIn } });
  }

  return { hook: sessionRefreshHook, refreshRoute, invalidate, cacheSize: () => recent.size };
}

export function createSessionRefreshHook(deps: Parameters<typeof createSessionRefresh>[0]) { return createSessionRefresh(deps).hook; }
