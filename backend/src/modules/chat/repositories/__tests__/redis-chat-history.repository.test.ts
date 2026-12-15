import assert from 'node:assert/strict';
import test from 'node:test';
import { RedisChatHistoryRepository, CHAT_HISTORY_MAX_MESSAGES, CHAT_HISTORY_TTL_SECONDS, buildChatHistoryKey } from '../redis-chat-history.repository.js';
import type { ChatHistoryMessage } from '../../models/chat-history.model.js';

function makeRedis() {
  const calls: Array<{ command: string; args: unknown[] }> = [];
  const redis = {
    async rpush(...args: unknown[]) { calls.push({ command: 'rpush', args }); return 1; },
    async ltrim(...args: unknown[]) { calls.push({ command: 'ltrim', args }); return 'OK'; },
    async expire(...args: unknown[]) { calls.push({ command: 'expire', args }); return 1; },
    async lrange(...args: unknown[]) {
      calls.push({ command: 'lrange', args });
      return [JSON.stringify({ id: 'message-1', role: 'student', content: 'Olá', createdAt: '2026-09-07T12:00:00.000Z' })];
    },
    async del(...args: unknown[]) { calls.push({ command: 'del', args }); return 1; },
  };
  return { redis, calls };
}

const scope = { studentId: 'student-1', monitorId: 'monitor-1', subjectId: 'subject-1' };

test('salva mensagem, limita histórico e renova TTL de cinco horas', async () => {
  const { redis, calls } = makeRedis();
  const repository = new RedisChatHistoryRepository(redis, 'production');

  await repository.append(scope, {
    id: 'message-1', role: 'student', content: 'Olá', createdAt: '2026-09-07T12:00:00.000Z',
  });

  // rpush devolve 1 (abaixo de 40): sem corte; o corte em bloco (40 → 20) está testado em chat-deepseek-cache.test.ts
  assert.equal(calls[0]?.command, 'rpush');
  assert.equal(calls[1]?.command, 'expire');
  assert.deepEqual(calls[1]?.args.slice(1), [CHAT_HISTORY_TTL_SECONDS]);
  assert.equal(calls.some((call) => call.command === 'ltrim'), false);
  assert.equal(CHAT_HISTORY_MAX_MESSAGES, 40);
});

test('lista mensagens em ordem e remove somente o escopo informado', async () => {
  const { redis, calls } = makeRedis();
  const repository = new RedisChatHistoryRepository(redis, 'production');

  const messages = await repository.list(scope);
  await repository.clear(scope);

  assert.equal(messages[0]?.content, 'Olá');
  assert.equal(calls[0]?.command, 'lrange');
  assert.deepEqual(calls[0]?.args.slice(1), [0, -1]);
  assert.equal(calls[1]?.command, 'del');
  assert.equal(calls[1]?.args[0], 'chat:history:v1:student-1:monitor-1:subject-1');
});

test('isola o histórico sandbox e mantém a leitura e exclusão da chave legada em produção', async () => {
  const values = new Map<string, string[]>();
  const redis = {
    async rpush(key: string, value: string) { const list = values.get(key) ?? []; list.push(value); values.set(key, list); return list.length; },
    async ltrim() { return 'OK'; },
    async expire() { return 1; },
    async lrange(key: string) { return values.get(key) ?? []; },
    async del(key: string) { return values.delete(key) ? 1 : 0; },
  };
  const legacyMessage: ChatHistoryMessage = { id: 'legacy', role: 'student', content: 'produção', createdAt: '2026-12-07T12:00:00.000Z' };
  const legacyKey = buildChatHistoryKey(scope, 'production');
  values.set(legacyKey, [JSON.stringify(legacyMessage)]);
  const production = new RedisChatHistoryRepository(redis, 'production');
  const sandbox = new RedisChatHistoryRepository(redis, 'sandbox');

  assert.notEqual(buildChatHistoryKey(scope, 'production'), buildChatHistoryKey(scope, 'sandbox'));
  assert.equal((await production.list(scope))[0]?.id, 'legacy');
  assert.deepEqual(await sandbox.list(scope), []);
  await sandbox.append(scope, { ...legacyMessage, id: 'sandbox', content: 'sandbox' });
  assert.equal((await production.list(scope))[0]?.id, 'legacy');
  assert.equal((await sandbox.list(scope))[0]?.id, 'sandbox');
  await sandbox.clear(scope);
  assert.equal(values.has(buildChatHistoryKey(scope, 'sandbox')), false);
  assert.equal(values.has(legacyKey), true);
  await production.clear(scope);
  assert.equal(values.has(legacyKey), false);
});

test('exige ambiente explícito ao montar chave de histórico', () => {
  assert.throws(() => buildChatHistoryKey(scope, undefined as never), /environment must be explicitly set/);
});
