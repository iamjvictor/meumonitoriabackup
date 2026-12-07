import type { ChatHistoryMessage, ChatHistoryScope } from '../models/chat-history.model.js';
import type { ChatHistoryPort } from '../ports/chat-history.port.js';
import { environmentScopedRedisKey, type RedisEnvironment } from '../../../core/redis-environment.js';

export const CHAT_HISTORY_TTL_SECONDS = 5 * 60 * 60;
export const CHAT_HISTORY_MAX_MESSAGES = 40;

export type RedisHistoryClient = {
  rpush(key: string, value: string): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  del(key: string): Promise<unknown>;
};

export class RedisChatHistoryRepository implements ChatHistoryPort {
  constructor(private readonly redis: RedisHistoryClient, private readonly environment: RedisEnvironment = 'production') {}

  async append(scope: ChatHistoryScope, message: ChatHistoryMessage): Promise<void> {
    const key = buildChatHistoryKey(scope, this.environment);
    await this.redis.rpush(key, JSON.stringify(message));
    await this.redis.ltrim(key, -CHAT_HISTORY_MAX_MESSAGES, -1);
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

export function buildChatHistoryKey(scope: ChatHistoryScope, environment: RedisEnvironment = 'production') {
  return environmentScopedRedisKey(`chat:history:v1:${scope.studentId}:${scope.monitorId}:${scope.subjectId}`, environment);
}
