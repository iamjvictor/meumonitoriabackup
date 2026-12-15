/**
 * Sessão única do ALUNO (spec sessao-unica-aluno-20261215): o último login vence; professores e admins não entram aqui.
 *
 * Regra (sem depender de onde o login aconteceu — senha pelo backend, OAuth ou magic link direto no Supabase):
 * - cada JWT do Supabase traz `session_id` (fixo durante toda a sessão, inclusive nos refreshes) e `amr[].timestamp` (hora do login dessa sessão);
 * - `auth:active_session:v1:{userId}` (Redis, com prefixo por ambiente) guarda { sid, at } da sessão ativa;
 * - pedido com o mesmo sid → passa; sid diferente com login MAIS NOVO que o ativo → vira a ativa (a antiga é derrubada); sid diferente com login
 *   mais antigo ou igual → SESSION_REPLACED. Sem registro → registra a sessão atual (migração suave: ninguém cai no deploy).
 * - Empate (dois logins no MESMO segundo: amr.timestamp só tem segundos): o login feito pelo backend chama o guard com `freshLogin` e,
 *   no empate, toma a vaga (é o mais novo, pela ordem de chegada ao registro, atômica no Lua). Pedidos comuns no empate NÃO trocam a vaga,
 *   então não há pingue-pongue entre as duas sessões.
 * - Comparar pela hora do login (e não por "quem chegou por último") evita o pingue-pongue entre dois aparelhos e torna a regra autocurável:
 *   se o Redis perder a chave, o próximo pedido de qualquer sessão registra e a de login mais novo volta a vencer. Por isso não há tabela-espelho
 *   (nem migração de banco).
 * - Redis fora do ar/lento → fail-open (deixa passar) com métrica `session_check_fail_open`; um disjuntor curto evita somar a espera em todo pedido.
 * - Cache em memória ≤ 5 s só para resultado POSITIVO (sid ativo); uma troca vista nesta instância atualiza o cache na hora.
 * - Logs sem e-mail e sem token: só hash do userId.
 * - Token derrubado E revogado no Supabase (signOut 'others'): o getUser falha antes do guard. Para a tela ver SESSION_REPLACED em TODA chamada
 *   até o JWT vencer, a troca grava o sid derrubado em `auth:replaced_sessions:v1:{userId}` (hash, TTL 2 h > vida do JWT); `wasReplaced` consulta
 *   esse registro (o sid é segredo do token, então um token forjado não descobre nada) e, só nas 2 h depois de uma troca, também aceita
 *   "sid diferente do ativo e login mais antigo que o ativo" (cobre uma 3ª sessão revogada junto que nunca foi registrada).
 */
import { createHash, randomUUID } from 'node:crypto';
import { environmentScopedRedisKey, type RedisEnvironment } from '../redis-environment.js';

export const SESSION_REPLACED_CODE = 'SESSION_REPLACED';
export const SESSION_REPLACED_MESSAGE = 'Sua conta foi acessada em outro dispositivo. Entre novamente para continuar.';
/** Igual ao cookie de refresh (30 dias): a chave some sozinha quando nenhuma sessão do aluno pode mais ser renovada. */
export const ACTIVE_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
/** Registro dos sids derrubados: maior que a vida do access token do Supabase (1 h), para cobrir o JWT antigo até ele vencer. */
export const REPLACED_SESSIONS_TTL_SECONDS = 60 * 60 * 2;

export type SessionClaims = { userId: string; sessionId: string; authTime: number; role: string | null; expiresAtMs: number | null };
export type ActiveSessionDecision = 'active' | 'registered' | 'replaced_previous' | 'rejected' | 'fail_open' | 'skipped';
export type ActiveSessionRedis = {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
};
type LogFn = (message: string, details: Record<string, unknown>) => void;

export const userHash = (userId: string) => createHash('sha256').update(userId).digest('hex').slice(0, 16);

/** Lê as claims do JWT JÁ VALIDADO pelo Supabase (getUser/refresh). Sem session_id ou sem amr → null (não dá para aplicar a regra). */
export function readSessionClaims(accessToken: string | undefined | null): SessionClaims | null {
  if (!accessToken) return null;
  try {
    const segment = accessToken.split('.')[1];
    if (!segment) return null;
    const payload = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as {
      sub?: unknown; session_id?: unknown; amr?: unknown; exp?: unknown; app_metadata?: { role?: unknown } | null;
    };
    if (typeof payload.sub !== 'string' || typeof payload.session_id !== 'string' || !payload.session_id) return null;
    const times = Array.isArray(payload.amr)
      ? payload.amr.map((entry) => (entry && typeof entry === 'object' ? Number((entry as { timestamp?: unknown }).timestamp) : NaN)).filter((value) => Number.isFinite(value) && value > 0)
      : [];
    if (times.length === 0) return null;
    const role = typeof payload.app_metadata?.role === 'string' ? payload.app_metadata.role : null;
    const expiresAtMs = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
    return { userId: payload.sub, sessionId: payload.session_id, authTime: Math.max(...times), role, expiresAtMs };
  } catch {
    return null;
  }
}

export const isStudentRole = (role: string | null | undefined) => role?.trim().toLowerCase() === 'student';

/**
 * Decisão atômica no Redis. Retorna { decisão, sid anterior }.
 * KEYS: sessão ativa, sids derrubados. ARGV: sid, authTime, ttl, ttl dos derrubados, freshLogin ('1' = login acabou de acontecer: vence o empate).
 * Valor guardado: JSON {sid, at}.
 */
const CHECK_SCRIPT = `
local current = redis.call('GET', KEYS[1])
local value = cjson.encode({ sid = ARGV[1], at = tonumber(ARGV[2]) })
if not current then
  redis.call('SET', KEYS[1], value, 'EX', tonumber(ARGV[3]))
  return { 'registered', '' }
end
local ok, stored = pcall(cjson.decode, current)
if not ok or type(stored) ~= 'table' or type(stored.sid) ~= 'string' then
  redis.call('SET', KEYS[1], value, 'EX', tonumber(ARGV[3]))
  return { 'registered', '' }
end
if stored.sid == ARGV[1] then
  return { 'active', '' }
end
local storedAt = tonumber(stored.at) or 0
if tonumber(ARGV[2]) > storedAt or (ARGV[5] == '1' and tonumber(ARGV[2]) == storedAt) then
  redis.call('SET', KEYS[1], value, 'EX', tonumber(ARGV[3]))
  redis.call('HSET', KEYS[2], stored.sid, tostring(stored.at or 0))
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
  return { 'replaced_previous', stored.sid }
end
return { 'rejected', stored.sid }
`;

/** Apaga a sessão ativa só se for a do logout (outra sessão mais nova continua). */
const CLEAR_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end
local ok, stored = pcall(cjson.decode, current)
if ok and type(stored) == 'table' and stored.sid == ARGV[1] then
  redis.call('DEL', KEYS[1])
  return 1
end
return 0
`;

const PEEK_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if not current then return '' end
local ok, stored = pcall(cjson.decode, current)
if ok and type(stored) == 'table' and type(stored.sid) == 'string' then return stored.sid end
return ''
`;

/**
 * Token recusado pelo Supabase: foi derrubado por login mais novo? KEYS: sessão ativa, sids derrubados. ARGV: sid, authTime.
 * 'tombstone' = sid registrado como derrubado; 'older' = houve troca nas últimas 2 h e este sid é outro, com login mais antigo que o ativo.
 */
const WAS_REPLACED_SCRIPT = `
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return 'tombstone' end
if redis.call('EXISTS', KEYS[2]) == 0 then return '' end
local current = redis.call('GET', KEYS[1])
if not current then return '' end
local ok, stored = pcall(cjson.decode, current)
if ok and type(stored) == 'table' and type(stored.sid) == 'string' and stored.sid ~= ARGV[1] and tonumber(ARGV[2]) < (tonumber(stored.at) or 0) then
  return 'older'
end
return ''
`;

/** Lock do login por e-mail. ARGV: token, ttl em ms. */
const LOCK_ACQUIRE_SCRIPT = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', tonumber(ARGV[2])) then return 1 end
return 0
`;
const LOCK_RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;
export const LOGIN_LOCK_TTL_MS = 5_000;

export type StudentSessionGuardOptions = {
  redis: ActiveSessionRedis;
  environment: RedisEnvironment;
  mode?: 'enforce' | 'monitor' | 'off';
  now?: () => number;
  cacheTtlMs?: number;
  breakerOpenMs?: number;
  log?: LogFn;
  /** Espera máxima pelo lock do login antes de seguir sem ele (fail-open). Padrão 6 s (> TTL do lock). */
  loginLockWaitMs?: number;
  /** Chamado quando uma sessão nova derruba a anterior (ex.: revogar as outras sessões no Supabase). Erros são engolidos. */
  onReplaced?: (claims: SessionClaims, accessToken: string) => Promise<void> | void;
};

export class StudentSessionGuard {
  private readonly positive = new Map<string, { sid: string; at: number }>();
  private breakerOpenUntil = 0;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly breakerOpenMs: number;
  private readonly log: LogFn;
  readonly mode: 'enforce' | 'monitor' | 'off';

  constructor(private readonly options: StudentSessionGuardOptions) {
    this.now = options.now ?? (() => Date.now());
    this.cacheTtlMs = Math.min(options.cacheTtlMs ?? 5_000, 5_000);
    this.breakerOpenMs = options.breakerOpenMs ?? 5_000;
    this.mode = options.mode ?? 'enforce';
    this.log = options.log ?? ((message, details) => console.log(message, details));
  }

  key(userId: string) {
    return environmentScopedRedisKey(`auth:active_session:v1:${userId}`, this.options.environment);
  }

  loginLockKey(email: string) {
    return environmentScopedRedisKey(`auth:login_lock:v1:${userHash(email.trim().toLowerCase())}`, this.options.environment);
  }

  /**
   * Serializa os logins da MESMA conta (lock por e-mail, SET NX PX 5 s com token; libera só o próprio). Dentro: criar a sessão no Supabase,
   * registrar a ativa e revogar as outras. Assim o signOut('others') de um login nunca pega a sessão recém-criada de um login paralelo e sobra
   * exatamente uma sessão, a do último registrado. Redis fora ou espera > loginLockWaitMs → segue sem lock (fail-open, com log).
   */
  async withLoginLock<T>(email: string, fn: () => Promise<T>): Promise<T> {
    if (this.mode === 'off') return fn();
    const key = this.loginLockKey(email);
    const token = randomUUID();
    const waitMs = this.options.loginLockWaitMs ?? 6_000;
    const started = Date.now();
    let acquired = false;
    try {
      while (!acquired) {
        acquired = Number(await this.options.redis.eval(LOCK_ACQUIRE_SCRIPT, 1, key, token, LOGIN_LOCK_TTL_MS)) === 1;
        if (acquired) break;
        if (Date.now() - started >= waitMs) {
          this.log('Lock do login não liberou a tempo: segue sem lock', { event: 'auth.login_lock_timeout', metric: 'login_lock_timeout' });
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 25)));
      }
    } catch (error) {
      this.log('Lock do login indisponível: segue sem lock (fail-open)', { event: 'auth.login_lock_fail_open', metric: 'session_check_fail_open', errorType: error instanceof Error ? error.name : 'UNKNOWN' });
    }
    try {
      return await fn();
    } finally {
      if (acquired) await this.options.redis.eval(LOCK_RELEASE_SCRIPT, 1, key, token).catch(() => undefined);
    }
  }

  replacedKey(userId: string) {
    return environmentScopedRedisKey(`auth:replaced_sessions:v1:${userId}`, this.options.environment);
  }

  /**
   * Checa um token de aluno já validado. `true` = pode seguir; `false` = sessão substituída (o chamador responde 401 SESSION_REPLACED).
   * Nunca lança: erro de Redis vira fail-open.
   */
  async check(accessToken: string, fallbackRole?: string | null, options: { freshLogin?: boolean } = {}): Promise<{ allowed: boolean; decision: ActiveSessionDecision }> {
    if (this.mode === 'off') return { allowed: true, decision: 'skipped' };
    const claims = readSessionClaims(accessToken);
    if (!claims) {
      this.log('Sessão sem session_id/amr: checagem de sessão única pulada', { event: 'auth.session_check_skipped', metric: 'session_check_skipped' });
      return { allowed: true, decision: 'skipped' };
    }
    if (!isStudentRole(fallbackRole ?? claims.role)) return { allowed: true, decision: 'skipped' };

    const cached = this.positive.get(claims.userId);
    if (cached && cached.sid === claims.sessionId && this.now() - cached.at < this.cacheTtlMs) return { allowed: true, decision: 'active' };
    if (this.now() < this.breakerOpenUntil) return this.failOpen(claims, 'breaker_open');
    const freshLogin = options.freshLogin ? '1' : '0';

    let result: unknown;
    try {
      result = await this.options.redis.eval(CHECK_SCRIPT, 2, this.key(claims.userId), this.replacedKey(claims.userId), claims.sessionId, Math.floor(claims.authTime), ACTIVE_SESSION_TTL_SECONDS, REPLACED_SESSIONS_TTL_SECONDS, freshLogin);
    } catch (error) {
      this.breakerOpenUntil = this.now() + this.breakerOpenMs;
      return this.failOpen(claims, error instanceof Error ? error.name : 'UNKNOWN');
    }
    const decision = (Array.isArray(result) ? String(result[0]) : 'fail_open') as ActiveSessionDecision;
    if (decision === 'rejected') {
      this.positive.delete(claims.userId);
      this.log('Sessão de aluno substituída por login mais novo', { event: 'auth.session_replaced_request', metric: 'session_replaced_request', user: userHash(claims.userId), mode: this.mode });
      return { allowed: this.mode !== 'enforce', decision };
    }
    if (decision === 'active' || decision === 'registered' || decision === 'replaced_previous') {
      this.positive.set(claims.userId, { sid: claims.sessionId, at: this.now() });
      if (decision === 'registered') this.log('Sessão ativa do aluno registrada', { event: 'auth.session_registered', metric: 'session_registered', user: userHash(claims.userId) });
      if (decision === 'replaced_previous') {
        this.log('Login novo derrubou a sessão anterior do aluno', { event: 'auth.session_replaced', metric: 'session_replaced', user: userHash(claims.userId), mode: this.mode });
        if (this.options.onReplaced) {
          try { await this.options.onReplaced(claims, accessToken); } catch (error) {
            this.log('Falha ao revogar sessões antigas no Supabase', { event: 'auth.session_revoke_others_failed', user: userHash(claims.userId), errorType: error instanceof Error ? error.name : 'UNKNOWN' });
          }
        }
      }
      return { allowed: true, decision };
    }
    return this.failOpen(claims, 'unexpected_reply');
  }

  /**
   * Link de vídeo `?pt=` (HLS nativo, sem Authorization): o token carrega o session_id de quem pediu. Só confere — nunca registra nem troca.
   * Sem registro ou Redis fora → passa (fail-open). `false` só quando há OUTRA sessão ativa.
   */
  async isActiveSession(userId: string, sessionId: string): Promise<boolean> {
    if (this.mode === 'off') return true;
    const cached = this.positive.get(userId);
    if (cached && cached.sid === sessionId && this.now() - cached.at < this.cacheTtlMs) return true;
    if (this.now() < this.breakerOpenUntil) { this.failOpenPeek(userId, 'breaker_open'); return true; }
    let stored: unknown;
    try { stored = await this.options.redis.eval(PEEK_SCRIPT, 1, this.key(userId)); } catch (error) {
      this.breakerOpenUntil = this.now() + this.breakerOpenMs;
      this.failOpenPeek(userId, error instanceof Error ? error.name : 'UNKNOWN');
      return true;
    }
    if (typeof stored !== 'string' || stored === '' || stored === sessionId) return true;
    this.log('Link de vídeo de sessão substituída recusado', { event: 'auth.session_replaced_request', metric: 'session_replaced_request', user: userHash(userId), channel: 'playback_token', mode: this.mode });
    return this.mode !== 'enforce';
  }

  /**
   * O Supabase RECUSOU este token (getUser/refresh falhou). `true` = é uma sessão de aluno derrubada por login mais novo e o JWT ainda não venceu:
   * o chamador responde SESSION_REPLACED em vez de UNAUTHENTICATED. Só leitura; nunca lança (Redis fora → false, o 401 segue genérico).
   * Só em `enforce` (em monitor/off ninguém é derrubado nem revogado).
   */
  async wasReplaced(accessToken: string | undefined | null): Promise<boolean> {
    if (this.mode !== 'enforce') return false;
    const claims = readSessionClaims(accessToken);
    if (!claims || claims.expiresAtMs === null || claims.expiresAtMs <= this.now()) return false;
    if (this.now() < this.breakerOpenUntil) return false;
    let result: unknown;
    try {
      result = await this.options.redis.eval(WAS_REPLACED_SCRIPT, 2, this.key(claims.userId), this.replacedKey(claims.userId), claims.sessionId, Math.floor(claims.authTime));
    } catch (error) {
      this.breakerOpenUntil = this.now() + this.breakerOpenMs;
      this.log('Checagem de sessão derrubada indisponível: 401 genérico', { event: 'auth.session_check_fail_open', metric: 'session_check_fail_open', user: userHash(claims.userId), reason: error instanceof Error ? error.name : 'UNKNOWN', channel: 'revoked_token' });
      return false;
    }
    if (result !== 'tombstone' && result !== 'older') return false;
    this.log('Sessão de aluno substituída por login mais novo', { event: 'auth.session_replaced_request', metric: 'session_replaced_request', user: userHash(claims.userId), mode: this.mode, channel: 'revoked_token', match: result });
    return true;
  }

  private failOpenPeek(userId: string, reason: string) {
    this.log('Checagem de sessão única indisponível: liberado (fail-open)', { event: 'auth.session_check_fail_open', metric: 'session_check_fail_open', user: userHash(userId), reason });
  }

  /** Logout (R7): apaga a sessão ativa se for a deste token. Best-effort. */
  async clear(accessToken: string | undefined | null) {
    const claims = readSessionClaims(accessToken);
    if (!claims || this.mode === 'off') return;
    this.positive.delete(claims.userId);
    try { await this.options.redis.eval(CLEAR_SCRIPT, 1, this.key(claims.userId), claims.sessionId); } catch (error) {
      this.log('Falha ao limpar a sessão ativa no logout', { event: 'auth.session_clear_failed', user: userHash(claims.userId), errorType: error instanceof Error ? error.name : 'UNKNOWN' });
    }
  }

  private failOpen(claims: SessionClaims, reason: string) {
    this.log('Checagem de sessão única indisponível: liberado (fail-open)', { event: 'auth.session_check_fail_open', metric: 'session_check_fail_open', user: userHash(claims.userId), reason });
    return { allowed: true, decision: 'fail_open' as const };
  }
}

let configured: StudentSessionGuard | null = null;
/** Ligado no server.ts. Sem configuração (testes e scripts), nada é checado. */
export function configureStudentSessionGuard(guard: StudentSessionGuard | null) { configured = guard; }
export function studentSessionGuard() { return configured; }
