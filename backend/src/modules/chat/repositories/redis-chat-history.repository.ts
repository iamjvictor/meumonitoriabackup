import type { ChatHistoryMessage, ChatHistoryScope } from '../models/chat-history.model.js';
import type { ChatHistoryPort } from '../ports/chat-history.port.js';
import { environmentScopedRedisKey, type RedisEnvironment } from '../../../core/redis-environment.js';

export const CHAT_HISTORY_TTL_SECONDS = 5 * 60 * 60;
/** Padrões do histórico em blocos: cresce até MAX e, ao passar, corta de uma vez para as últimas KEEP (ver CHAT_HISTORY_MAX/CHAT_HISTORY_KEEP). */
export const CHAT_HISTORY_MAX_MESSAGES = 40;
export const CHAT_HISTORY_KEEP_MESSAGES = 20;

export type RedisHistoryClient = {
  rpush(key: string, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  del(key: string): Promise<unknown>;
};

export class RedisChatHistoryRepository implements ChatHistoryPort {
  private readonly maxMessages: number;
  private readonly keepMessages: number;

  constructor(
    private readonly redis: RedisHistoryClient,
    private readonly environment: RedisEnvironment,
    options: { maxMessages?: number; keepMessages?: number } = {},
  ) {
    this.maxMessages = Math.max(2, Math.floor(options.maxMessages ?? CHAT_HISTORY_MAX_MESSAGES));
    this.keepMessages = Math.min(Math.max(1, Math.floor(options.keepMessages ?? CHAT_HISTORY_KEEP_MESSAGES)), this.maxMessages - 1);
  }

  /**
   * Compactação em blocos (no lugar da janela deslizante de 40): a lista só cresce por rpush até `maxMessages`; ao passar disso corta DE UMA VEZ
   * para as últimas `keepMessages`. Entre dois cortes o início do histórico não muda, então o prefixo enviado ao modelo é estável e o cache de prompt vale.
   */
  async append(scope: ChatHistoryScope, message: ChatHistoryMessage): Promise<void> {
    const key = buildChatHistoryKey(scope, this.environment);
    const length = await this.redis.rpush(key, JSON.stringify(message));
    if (length > this.maxMessages) await this.redis.ltrim(key, -this.keepMessages, -1);
    await this.redis.expire(key, CHAT_HISTORY_TTL_SECONDS);
  }

  async list(scope: ChatHistoryScope): Promise<ChatHistoryMessage[]> {
    const values = await this.redis.lrange(buildChatHistoryKey(scope, this.environment), 0, -1);
    return values.map((value) => JSON.parse(value) as ChatHistoryMessage);
  }

  async clear(scope: ChatHistoryScope): Promise<void> {
    await this.redis.del(buildChatHistoryKey(scope, this.environment));
  }
}

export function buildChatHistoryKey(scope: ChatHistoryScope, environment: RedisEnvironment) {
  return environmentScopedRedisKey(`chat:history:v1:${scope.studentId}:${scope.monitorId}:${scope.subjectId}`, environment);
}
