/**
 * G5 — estado do agente por conversa, versionado, no Redis.
 * Chave derivada SÓ no servidor do escopo autorizado (monitorId, studentId); nada vem do cliente.
 * O histórico continua na lista chat:history:v1 (compactação em blocos do cache de prompt, spec DeepSeek R4); este objeto guarda versão,
 * contadores do dia, pausa e timestamps. Estado ilegível ou de outra versão → reset seguro com log.
 */
import { createHash } from 'node:crypto';
import { environmentScopedRedisKey, type RedisEnvironment } from '../../../core/redis-environment.js';
import { logGuardrail } from './guardrail-log.js';

export const CHAT_STATE_SCHEMA_VERSION = 1;
const STATE_TTL_SECONDS = 2 * 24 * 60 * 60;

export type ChatAgentState = {
  schemaVersion: typeof CHAT_STATE_SCHEMA_VERSION;
  /** dia local (America/Sao_Paulo) a que os contadores se referem */
  day: string;
  counters: { messagesToday: number; injectionsToday: number };
  pausedUntil: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ChatStateScope = { monitorId: string; studentId: string };
export type RedisStateClient = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
};

export type ChatStateLimits = { dailyMessageLimit: number; injectionPauseThreshold: number; injectionPauseMinutes: number };

export type AdmitResult =
  | { allowed: true; state: ChatAgentState }
  | { allowed: false; reason: 'CHAT_DAILY_LIMIT' | 'CHAT_PAUSED'; retryAfterSeconds: number; state: ChatAgentState };

export class ChatLimitError extends Error {
  constructor(readonly code: 'CHAT_DAILY_LIMIT' | 'CHAT_PAUSED', readonly retryAfterSeconds: number) { super(code); }
}

export function localDay(now: Date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function secondsUntilNextLocalDay(now: Date) {
  const [y, m, d] = localDay(now).split('-').map(Number) as [number, number, number];
  const nextMidnightUtc = Date.UTC(y, m - 1, d + 1, 3, 0, 0); // São Paulo = UTC-3, sem horário de verão desde 2019
  return Math.max(60, Math.ceil((nextMidnightUtc - now.getTime()) / 1000));
}

export function freshState(now: Date): ChatAgentState {
  const iso = now.toISOString();
  return { schemaVersion: CHAT_STATE_SCHEMA_VERSION, day: localDay(now), counters: { messagesToday: 0, injectionsToday: 0 }, pausedUntil: null, createdAt: iso, updatedAt: iso };
}

/** Valida o JSON lido; qualquer coisa fora do formato atual vira null (o chamador reseta). */
export function parseState(raw: string): ChatAgentState | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const state = value as Partial<ChatAgentState>;
  const counters = state.counters as Partial<ChatAgentState['counters']> | undefined;
  const nonNegativeInt = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (state.schemaVersion !== CHAT_STATE_SCHEMA_VERSION) return null;
  if (typeof state.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(state.day)) return null;
  if (!counters || !nonNegativeInt(counters.messagesToday) || !nonNegativeInt(counters.injectionsToday)) return null;
  if (state.pausedUntil !== null && (typeof state.pausedUntil !== 'string' || Number.isNaN(Date.parse(state.pausedUntil)))) return null;
  if (typeof state.createdAt !== 'string' || typeof state.updatedAt !== 'string') return null;
  return state as ChatAgentState;
}

/** Hash curto do escopo, só para correlacionar logs sem expor ids. */
export function scopeHash(scope: ChatStateScope) {
  return createHash('sha256').update(`${scope.monitorId}:${scope.studentId}`).digest('hex').slice(0, 12);
}

export function buildChatStateKey(scope: ChatStateScope, environment: RedisEnvironment) {
  return environmentScopedRedisKey(`chat:state:v${CHAT_STATE_SCHEMA_VERSION}:${scope.monitorId}:${scope.studentId}`, environment);
}

export class ChatAgentStateStore {
  constructor(
    private readonly redis: RedisStateClient,
    private readonly environment: RedisEnvironment,
    private readonly limits: ChatStateLimits,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async load(scope: ChatStateScope): Promise<ChatAgentState> {
    const now = this.clock();
    const raw = await this.redis.get(buildChatStateKey(scope, this.environment));
    if (raw === null) return freshState(now);
    const parsed = parseState(raw);
    if (!parsed) {
      logGuardrail('chat.state_reset', { metric: 'chat_state_reset', reason: 'corrupt_or_old_version', scope: scopeHash(scope) });
      return freshState(now);
    }
    if (parsed.day !== localDay(now)) return { ...parsed, day: localDay(now), counters: { messagesToday: 0, injectionsToday: 0 } };
    return parsed;
  }

  private async save(scope: ChatStateScope, state: ChatAgentState) {
    await this.redis.set(buildChatStateKey(scope, this.environment), JSON.stringify({ ...state, updatedAt: this.clock().toISOString() }), 'EX', STATE_TTL_SECONDS);
  }

  /** Antes de processar: pausa ativa ou limite diário recusam; senão conta a mensagem. */
  async admit(scope: ChatStateScope, options: { exemptFromDailyLimit?: boolean } = {}): Promise<AdmitResult> {
    const now = this.clock();
    const state = await this.load(scope);
    if (state.pausedUntil && Date.parse(state.pausedUntil) > now.getTime()) {
      return { allowed: false, reason: 'CHAT_PAUSED', retryAfterSeconds: Math.ceil((Date.parse(state.pausedUntil) - now.getTime()) / 1000), state };
    }
    if (!options.exemptFromDailyLimit && state.counters.messagesToday >= this.limits.dailyMessageLimit) {
      return { allowed: false, reason: 'CHAT_DAILY_LIMIT', retryAfterSeconds: secondsUntilNextLocalDay(now), state };
    }
    const next: ChatAgentState = { ...state, pausedUntil: null, counters: { ...state.counters, messagesToday: state.counters.messagesToday + 1 } };
    await this.save(scope, next);
    return { allowed: true, state: next };
  }

  /** Injeção bloqueada: conta; ao chegar no limite do dia, pausa por N minutos. */
  async recordInjection(scope: ChatStateScope): Promise<{ paused: boolean; state: ChatAgentState }> {
    const now = this.clock();
    const state = await this.load(scope);
    const injectionsToday = state.counters.injectionsToday + 1;
    const paused = injectionsToday >= this.limits.injectionPauseThreshold;
    const next: ChatAgentState = {
      ...state,
      counters: { ...state.counters, injectionsToday: paused ? 0 : injectionsToday },
      pausedUntil: paused ? new Date(now.getTime() + this.limits.injectionPauseMinutes * 60_000).toISOString() : state.pausedUntil,
    };
    await this.save(scope, next);
    return { paused, state: next };
  }
}
