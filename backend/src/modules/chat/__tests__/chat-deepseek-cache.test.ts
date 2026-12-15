import assert from 'node:assert/strict';
import test from 'node:test';
import { env } from '../../../config/env.js';
import { OpenRouterClient, StructuredCompletionError, parseChatUsage } from '../../../worker/client/openrouter.client.js';
import { OpenRouterChatGateway, buildProviderPreferences } from '../providers/openrouter-chat.gateway.js';
import { ChatPromptBuilder } from '../services/chat-prompt.builder.js';
import { RedisChatHistoryRepository, type RedisHistoryClient } from '../repositories/redis-chat-history.repository.js';
import type { ChatPromptMessage } from '../models/chat-generation.model.js';
import type { ChatHistoryMessage } from '../models/chat-history.model.js';

// ---- corpo da requisição ao OpenRouter (cliente real, fetch falso) ----
async function captureBody(call: (client: OpenRouterClient) => Promise<unknown>, payload: unknown = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) {
  const original = globalThis.fetch; const originalLog = console.log; let body: Record<string, unknown> | null = null;
  (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY ??= 'test-key';
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => { body = JSON.parse(init.body ?? '{}'); return new Response(JSON.stringify(payload), { status: 200 }); }) as typeof fetch;
  console.log = () => undefined;
  try { await call(new OpenRouterClient()); } finally { globalThis.fetch = original; console.log = originalLog; }
  return body as unknown as Record<string, unknown>;
}
const messages = [{ role: 'system' as const, content: 's' }, { role: 'user' as const, content: 'u' }];

test('A1: com as envs vazias o body da requisição é idêntico ao atual (sem provider nem usage)', async () => {
  const body = await captureBody((client) => client.createChatCompletion({ messages, model: 'qwen/qwen3-30b-a3b', maxTokens: 600, temperature: 0.2 }));
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'reasoning', 'temperature']);
  assert.equal('provider' in body, false); assert.equal('usage' in body, false);
  // pelo gateway, sem ordem configurada: o cliente recebe só ZDR + deny (privacidade por padrão) e usage; nada de reasoningEffort
  const calls: Array<Record<string, unknown>> = [];
  const gateway = new OpenRouterChatGateway({ async createChatCompletion(input) { calls.push(input as never); return { content: 'ok', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }; } }, undefined, { model: 'qwen/qwen3-30b-a3b', maxTokens: 600, temperature: 0.2, timeoutMs: 1000 });
  const original = console.log; console.log = () => undefined; try { await gateway.generate({ message: 'oi', history: [], studentId: 's', teacherId: 't', monitorId: 'm', subjectId: 'x', questionContext: null } as never); } finally { console.log = original; }
  // Privacidade por padrão (TL 15/12): sem ordem, o body ainda leva zdr + data_collection=deny.
  const zdrOnly = { data_collection: 'deny', zdr: true };
  assert.equal('reasoningEffort' in calls[0]!, false); assert.deepEqual(calls[0]!.provider, zdrOnly); assert.equal(calls[0]!.usageInclude, true);
  assert.deepEqual(buildProviderPreferences({}), zdrOnly); assert.deepEqual(buildProviderPreferences({ providerOrder: [' ', ''] }), zdrOnly);
});

test('A2: com as envs do DeepSeek o body leva model, provider.order, allow_fallbacks=false, data_collection=deny, zdr e usage.include', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const client = new OpenRouterClient();
  const gateway = new OpenRouterChatGateway({ async createChatCompletion(input) { calls.push(input as never); return client.createChatCompletion({ ...input }); } }, undefined,
    { model: 'deepseek/deepseek-v4-flash', maxTokens: 1200, temperature: 0.2, timeoutMs: 1000, providerOrder: ['deepinfra/fp8'], reasoningEffort: 'none' });
  const original = globalThis.fetch; const originalLog = console.log; let body: Record<string, any> = {};
  (env as { OPENROUTER_API_KEY?: string }).OPENROUTER_API_KEY ??= 'test-key';
  globalThis.fetch = (async (_u: unknown, init: { body?: string }) => { body = JSON.parse(init.body ?? '{}'); return new Response(JSON.stringify({ provider: 'DeepInfra', choices: [{ message: { content: 'Resposta' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 }, cost: 0.0000123 } }), { status: 200 }); }) as typeof fetch;
  const lines: string[] = []; console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await gateway.generate({ message: 'oi', history: [], requestId: 'req-1', studentId: 's', teacherId: 't', monitorId: 'm', subjectId: 'x', questionContext: null } as never); } finally { globalThis.fetch = original; console.log = originalLog; }
  assert.equal(body.model, 'deepseek/deepseek-v4-flash'); assert.equal(body.max_tokens, 1200);
  assert.deepEqual(body.provider, { order: ['deepinfra/fp8'], allow_fallbacks: false, data_collection: 'deny', zdr: true });
  assert.deepEqual(body.usage, { include: true }); assert.deepEqual(body.reasoning, { effort: 'none' });
  const usageLine = lines.find((line) => line.startsWith('{') && line.includes('chat.generation_usage'));
  assert.ok(usageLine, 'uma linha JSON de uso por resposta');
  const usage = JSON.parse(usageLine!);
  assert.deepEqual(usage, { event: 'chat.generation_usage', requestId: 'req-1', model: 'deepseek/deepseek-v4-flash', provider: 'DeepInfra', promptTokens: 100, cachedTokens: 80, completionTokens: 20, costUsd: 0.0000123, latencyMs: usage.latencyMs });
  assert.ok(!usageLine!.includes('Resposta') && !usageLine!.includes('"oi"'), 'sem texto do aluno nem da resposta');
  // fallback ligado: provider.only com a mesma lista (nunca cai fora dela) + order + zdr + data_collection=deny
  assert.deepEqual(buildProviderPreferences({ providerOrder: ['deepinfra/fp8', 'parasail'], providerFallbacks: true }), { order: ['deepinfra/fp8', 'parasail'], only: ['deepinfra/fp8', 'parasail'], allow_fallbacks: true, data_collection: 'deny', zdr: true });
  // fallback desligado (padrão): sem `only`
  const off = buildProviderPreferences({ providerOrder: ['deepinfra/fp8', 'parasail'] }) as { allow_fallbacks?: boolean }; assert.equal('only' in off, false); assert.equal(off.allow_fallbacks, false);
  const zdrOnly = { data_collection: 'deny', zdr: true };
  assert.deepEqual(buildProviderPreferences({ providerOrder: [] }), zdrOnly); assert.deepEqual(buildProviderPreferences({ providerFallbacks: true }), zdrOnly); // env vazia: só ZDR + deny, sem ordem
});

test('A3: em 3 turnos seguidos o prefixo (system + histórico anterior) é byte a byte igual ao do turno anterior', () => {
  const builder = new ChatPromptBuilder();
  const history: ChatHistoryMessage[] = [];
  const turn = (message: string): ChatPromptMessage[] => builder.build({ message, history: [...history], ragContext: `[EVIDÊNCIAS]\ntrecho diferente para: ${message}`, questionContext: null } as never);
  const base = { id: 'x', createdAt: '2026-12-15T00:00:00.000Z' };
  let previous: ChatPromptMessage[] | null = null;
  for (const [index, question] of ['O que é mol?', 'E massa molar?', 'Dê um exemplo'].entries()) {
    const prompt = turn(question);
    if (previous) {
      const previousPrefix: string = JSON.stringify(previous.slice(0, -1)); // system + histórico do turno anterior
      assert.equal(JSON.stringify(prompt.slice(0, previous.length - 1)), previousPrefix, `turno ${index + 1}: prefixo mudou`);
    }
    assert.equal(prompt[0]!.role, 'system'); assert.equal(prompt.at(-1)!.role, 'user'); assert.ok(prompt.at(-1)!.content.includes(question)); // o que muda fica na última mensagem
    history.push({ ...base, id: `s${index}`, role: 'student', content: question }, { ...base, id: `a${index}`, role: 'assistant', content: `Resposta ${index}` } as ChatHistoryMessage);
    previous = prompt;
  }
  const first = turn('a'), second = turn('b'); assert.equal(first[0]!.content, second[0]!.content); // system sem nada dinâmico
  assert.ok(!/\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-[0-9a-f]{4}/.test(first[0]!.content), 'sem data nem id no system');
});

// ---- histórico em blocos ----
function fakeRedis() {
  const lists = new Map<string, string[]>(); const trims: number[] = [];
  const redis: RedisHistoryClient = {
    async rpush(key, value) { const list = lists.get(key) ?? []; list.push(value); lists.set(key, list); return list.length; },
    async ltrim(key, start) { const list = lists.get(key) ?? []; trims.push(list.length); lists.set(key, start < 0 ? list.slice(start) : list.slice(start)); return 'OK'; },
    async expire() { return 1; }, async lrange(key) { return [...(lists.get(key) ?? [])]; }, async del(key) { lists.delete(key); return 1; },
  };
  return { redis, lists, trims };
}
const scope = { studentId: 's1', monitorId: 'm1', subjectId: 'x1' };
const msg = (n: number): ChatHistoryMessage => ({ id: `m${n}`, role: n % 2 ? 'assistant' : 'student', content: `mensagem ${n}`, createdAt: '2026-12-15T00:00:00.000Z' } as ChatHistoryMessage);

test('A4: compactação 40 → 20 acontece uma vez só; entre cortes o início do histórico não muda', async () => {
  const { redis, trims } = fakeRedis(); const repository = new RedisChatHistoryRepository(redis, 'production');
  const firsts: string[] = [];
  for (let n = 1; n <= 40; n += 1) { await repository.append(scope, msg(n)); firsts.push((await repository.list(scope))[0]!.id); }
  assert.deepEqual(trims, []); assert.ok(firsts.every((id) => id === 'm1')); assert.equal((await repository.list(scope)).length, 40);
  await repository.append(scope, msg(41)); // passou de 40: corta de uma vez para as últimas 20
  const afterCut = await repository.list(scope);
  assert.deepEqual(trims, [41]); assert.equal(afterCut.length, 20); assert.equal(afterCut[0]!.id, 'm22'); assert.equal(afterCut.at(-1)!.id, 'm41');
  for (let n = 42; n <= 60; n += 1) { await repository.append(scope, msg(n)); assert.equal((await repository.list(scope))[0]!.id, 'm22', `início mudou na mensagem ${n}`); }
  assert.equal(trims.length, 1); assert.equal((await repository.list(scope)).length, 39); // 20 + 19 (m42..m60)
  await repository.append(scope, msg(61)); await repository.append(scope, msg(62)); assert.equal(trims.length, 2); // próximo corte só depois de passar de 40 de novo
  const custom = new RedisChatHistoryRepository(fakeRedis().redis, 'production', { maxMessages: 6, keepMessages: 100 }); // keep é limitado a max-1
  for (let n = 1; n <= 7; n += 1) await custom.append(scope, msg(n)); assert.equal((await custom.list(scope)).length, 5);
});

// ---- uso ----
test('A5: o parser de uso lê cachedTokens e custo e aceita resposta sem esses campos', () => {
  assert.deepEqual(parseChatUsage({ provider: 'DeepInfra', usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 80 }, cost: 0.001 } }),
    { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedTokens: 80, costUsd: 0.001, provider: 'DeepInfra' });
  for (const payload of [{ usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }, { usage: { prompt_tokens_details: null, cost: null } }, {}, null, undefined]) {
    const usage = parseChatUsage(payload as never); assert.equal(usage.cachedTokens, null); assert.equal(usage.costUsd, null); assert.equal(usage.provider, null);
  }
  assert.equal(parseChatUsage({ usage: { prompt_tokens: 5 } }).completionTokens, 0);
});

test('resposta cortada por limite (finish_reason=length) gera log/métrica chat.generation_truncated e a 2ª tentativa dobra o limite', async () => {
  let n = 0; const seen: number[] = [];
  const gateway = new OpenRouterChatGateway({ async createChatCompletion(input) { n += 1; seen.push(input.maxTokens!); if (n === 1) throw new StructuredCompletionError('MODEL_OUTPUT_TRUNCATED', 'x', { model: 'm', finishReason: 'length' }); return { content: 'ok', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }; } }, undefined, { model: 'm', maxTokens: 1200, temperature: 0.2, timeoutMs: 1000 });
  const lines: string[] = []; const original = console.log; console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { await gateway.generate({ message: 'oi', history: [], requestId: 'r', studentId: 's', teacherId: 't', monitorId: 'm', subjectId: 'x', questionContext: null } as never); } finally { console.log = original; }
  assert.deepEqual(seen, [1200, 2400]);
  const truncated = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.event === 'chat.generation_truncated');
  assert.deepEqual(truncated && { metric: truncated.metric, finishReason: truncated.finishReason, willRetry: truncated.willRetry, maxTokens: truncated.maxTokens }, { metric: 'chat_generation_truncated', finishReason: 'length', willRetry: true, maxTokens: 1200 });
});

test('body com CHAT_AI_PROVIDER_FALLBACKS=true leva order + only (mesma lista) e a lista da env aceita vírgulas', async () => {
  const gateway = new OpenRouterChatGateway(new OpenRouterClient(), undefined, { model: 'deepseek/deepseek-v4-flash', maxTokens: 1200, temperature: 0.2, timeoutMs: 1000, providerOrder: ['deepinfra/fp8', 'parasail'], providerFallbacks: true });
  const body = await captureBody(() => gateway.generate({ message: 'oi', history: [], studentId: 's', teacherId: 't', monitorId: 'm', subjectId: 'x', questionContext: null } as never));
  assert.deepEqual(body.provider, { order: ['deepinfra/fp8', 'parasail'], only: ['deepinfra/fp8', 'parasail'], allow_fallbacks: true, data_collection: 'deny', zdr: true });
  assert.deepEqual(body.usage, { include: true });
});
