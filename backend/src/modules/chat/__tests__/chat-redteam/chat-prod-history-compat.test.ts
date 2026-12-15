/**
 * Compatibilidade com o histórico JÁ GRAVADO em produção (release-videos 2ad8fdc, revisão de prod 00058) ao subir o chat com guardrails.
 * - Prod (ASAAS_ENV=production) usa a chave SEM prefixo `chat:history:v1:<aluno>:<monitor>:<matéria>`; o formato da mensagem é o de 2ad8fdc
 *   (id, role, content, createdAt, questionContext, contextAttachment, imageAttachmentIds), sem `excludedFromContext`.
 * - O código novo lê esse histórico sem erro e SEM perder nada (tela mostra tudo; o Redis não é reescrito), continua a conversa com os turnos
 *   de estudo no contexto e tira do contexto os redirecionamentos antigos (reconhecidos pelo texto).
 * - Se não der para ler (JSON quebrado, formato estranho), reset seguro: apaga só aquela conversa, registra chat.history_reset e o aluno é atendido.
 * Redis falso em memória, mesma API do ioredis usada pelo repositório; sem dados de alunos reais.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { RedisChatHistoryRepository, type RedisHistoryClient } from '../../repositories/redis-chat-history.repository.js';
import { SafeChatHistory } from '../../guardrails/safe-history.js';
import { ChatService } from '../../services/chat.service.js';
import { ChatRagService } from '../../rag/services/chat-rag.service.js';
import { ChatPromptBuilder } from '../../services/chat-prompt.builder.js';
import { ChatGuardrails } from '../../guardrails/chat-guardrails.js';
import type { ChatGenerationInput, ChatPromptMessage } from '../../models/chat-generation.model.js';

const CANARY = 'mm-prod-compat-canary-01';
const SCOPE = { studentId: 'aluno-teste-1', teacherId: 'prof-teste-1', monitorId: 'monitor-teste-1', subjectId: 'materia-teste-1' };
/** Chave literal de prod (não usa buildChatHistoryKey de propósito: se o formato da chave mudar, este teste quebra). */
const PROD_KEY = `chat:history:v1:${SCOPE.studentId}:${SCOPE.monitorId}:${SCOPE.subjectId}`;
const OTHER_PROD_KEY = 'chat:history:v1:aluno-teste-2:monitor-teste-1:materia-teste-1';

/** Mensagens exatamente como o serviço de 2ad8fdc grava (JSON.stringify do objeto, na ordem dos campos de lá). */
const PROD_RAW = [
  JSON.stringify({ id: '0b0e8a52-1d8a-4f0e-9d7c-000000000001', role: 'student', content: 'O que é aceleração?', createdAt: '2026-12-14T13:00:00.000Z', questionContext: null, contextAttachment: null, imageAttachmentIds: [] }),
  JSON.stringify({ id: '0b0e8a52-1d8a-4f0e-9d7c-000000000002', role: 'assistant', content: 'Aceleração é a variação da velocidade no tempo.', createdAt: '2026-12-14T13:00:03.000Z' }),
  JSON.stringify({ id: '0b0e8a52-1d8a-4f0e-9d7c-000000000003', role: 'student', content: 'Quem ganhou o jogo ontem?', createdAt: '2026-12-14T13:01:00.000Z', questionContext: null, contextAttachment: null, imageAttachmentIds: [] }),
  JSON.stringify({ id: '0b0e8a52-1d8a-4f0e-9d7c-000000000004', role: 'assistant', content: 'Esse assunto está fora do tema do monitor Física ENEM, então não vou responder por aqui. Posso ajudar com Física. Pergunte sobre eles ou envie uma questão do material.', createdAt: '2026-12-14T13:01:01.000Z' }),
  JSON.stringify({ id: '0b0e8a52-1d8a-4f0e-9d7c-000000000005', role: 'student', content: 'Me explica a questão 4?', createdAt: '2026-12-14T13:02:00.000Z',
    questionContext: { questionId: '5f1c2d3e-0000-4000-8000-000000000004', questionAttemptId: null, monitorId: SCOPE.monitorId, subjectId: SCOPE.subjectId, topicId: null, number: 4, selectedOption: 'B' },
    contextAttachment: { type: 'QUESTION', id: '5f1c2d3e-0000-4000-8000-000000000004', attemptId: null, monitorId: SCOPE.monitorId, subjectId: SCOPE.subjectId }, imageAttachmentIds: [] }),
  JSON.stringify({ id: '0b0e8a52-1d8a-4f0e-9d7c-000000000006', role: 'assistant', content: 'Na questão 4, a força resultante é 10 N, então a = F/m = 5 m/s².', createdAt: '2026-12-14T13:02:04.000Z' }),
];

class FakeRedis implements RedisHistoryClient {
  lists = new Map<string, string[]>();
  deleted: string[] = [];
  async rpush(key: string, value: string) { const list = this.lists.get(key) ?? []; list.push(value); this.lists.set(key, list); return list.length; }
  async ltrim(key: string, start: number, stop: number) { const list = this.lists.get(key) ?? []; const from = start < 0 ? list.length + start : start; const to = stop < 0 ? list.length + stop : stop; this.lists.set(key, list.slice(Math.max(0, from), to + 1)); }
  async expire() { return 1; }
  async lrange(key: string) { return [...(this.lists.get(key) ?? [])]; }
  async del(key: string) { this.deleted.push(key); this.lists.delete(key); return 1; }
}

class RecordingGateway {
  prompts: ChatPromptMessage[][] = [];
  inputs: ChatGenerationInput[] = [];
  private readonly builder = new ChatPromptBuilder(CANARY);
  async generate(input: ChatGenerationInput) {
    this.inputs.push(input); this.prompts.push(this.builder.build(input));
    return { content: 'Continuando: a segunda lei diz que F = m · a (material do professor, p. 3).' };
  }
}

const knowledge = {
  async retrieve(input: { message: string }) {
    const content = 'Trecho do material: força resultante = massa × aceleração.';
    return { used: true, retrievalQuery: input.message, context: content,
      citations: [{ chunkId: 'c1', documentId: '7d3c1b9e-0000-4000-8000-000000000001', blockId: 'b1', pageStart: 3, pageEnd: 3, score: 0.7, content }],
      metrics: { candidateCount: 1, selectedCount: 1, durationMs: 1, scoreAverage: 0.7, scoreMin: 0.7, scoreMax: 0.7 } };
  },
};
const onTopic = { async classify() { return { within: true, injection: false, model: 'mock', promptTokens: 1, completionTokens: 1, estimatedCostUsd: 0, latencyMs: 0 }; } };
const theme = { getTheme: async () => ({ monitorName: 'Física ENEM', subjects: ['Física'], topics: ['Mecânica'] }) };

function build(redis: FakeRedis, environment: 'production' | 'sandbox' = 'production') {
  const gateway = new RecordingGateway();
  // Mesma composição do chat.module: repositório Redis embrulhado pelo SafeChatHistory.
  const service = new ChatService(new SafeChatHistory(new RedisChatHistoryRepository(redis, environment)), gateway as never, new ChatRagService(knowledge as never),
    undefined, undefined, undefined, undefined, theme as never, 'redirect', onTopic as never, new ChatGuardrails({ canary: CANARY }));
  return { service, gateway };
}

const logs: string[] = [];
const quiet = async <T>(fn: () => Promise<T>) => {
  const l = console.log; const w = console.warn; const e = console.error;
  console.log = (...args: unknown[]) => { logs.push(args.map((arg) => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); };
  console.warn = console.log; console.error = console.log;
  try { return await fn(); } finally { console.log = l; console.warn = w; console.error = e; }
};

test('prod: histórico antigo (chave sem prefixo, formato 2ad8fdc) é lido inteiro, sem reescrever o Redis, e a conversa continua', async () => {
  const redis = new FakeRedis();
  redis.lists.set(PROD_KEY, [...PROD_RAW]);
  redis.lists.set(OTHER_PROD_KEY, [PROD_RAW[0]!]);
  const { service, gateway } = build(redis);

  const listed = await quiet(() => service.listMessages(SCOPE));
  assert.deepEqual(listed, PROD_RAW.map((raw) => JSON.parse(raw)), 'tela recebe as 6 mensagens antigas, inclusive o redirecionamento antigo, sem perda');

  const result = await quiet(() => service.sendMessage({ ...SCOPE, questionContext: null, message: 'E a segunda lei de Newton, como fica nessa questão?' }));
  assert.match(result.assistantMessage.content, /F = m · a/);
  const stored = redis.lists.get(PROD_KEY)!;
  assert.equal(stored.length, PROD_RAW.length + 2, 'só acrescenta a pergunta e a resposta novas');
  assert.deepEqual(stored.slice(0, PROD_RAW.length), PROD_RAW, 'mensagens antigas byte a byte iguais (sem migração nem reescrita)');
  assert.deepEqual(redis.deleted, [], 'nenhum reset');
  assert.deepEqual(redis.lists.get(OTHER_PROD_KEY), [PROD_RAW[0]], 'conversa de outro aluno intacta');
  assert.deepEqual([...redis.lists.keys()].sort(), [OTHER_PROD_KEY, PROD_KEY].sort(), 'em prod nenhuma chave nova com prefixo');

  const prompt = JSON.stringify(gateway.prompts[0]);
  assert.ok(prompt.includes('Aceleração é a variação da velocidade no tempo.'), 'turno de estudo antigo vai como contexto');
  assert.ok(prompt.includes('a = F/m = 5 m/s²'), 'turno antigo com questão anexada vai como contexto');
  assert.ok(!prompt.includes('Quem ganhou o jogo ontem?') && !prompt.includes('fora do tema do monitor'), 'redirecionamento antigo (sem a marca nova) fica fora do contexto');
  assert.equal(gateway.prompts[0]![0]!.role, 'system');

  // A tela continua mostrando tudo depois do turno novo.
  assert.equal((await quiet(() => service.listMessages(SCOPE))).length, PROD_RAW.length + 2);
});

test('hmg/sandbox: lê só a chave com prefixo sandbox: e nunca toca na chave de prod', async () => {
  const redis = new FakeRedis();
  redis.lists.set(PROD_KEY, [...PROD_RAW]);
  const { service } = build(redis, 'sandbox');
  assert.deepEqual(await quiet(() => service.listMessages(SCOPE)), []);
  await quiet(() => service.sendMessage({ ...SCOPE, questionContext: null, message: 'O que é inércia?' }));
  assert.deepEqual(redis.lists.get(PROD_KEY), PROD_RAW);
  assert.equal(redis.lists.get(`sandbox:${PROD_KEY}`)?.length, 2);
});

test('histórico ilegível ou fora do formato: reset seguro só daquela conversa, com log, e o aluno é atendido', async () => {
  const cases: Array<[string, string[]]> = [
    ['JSON quebrado', [PROD_RAW[0]!, '{"id":"x","role":"student","content":"O que é']],
    ['papel desconhecido', [PROD_RAW[0]!, JSON.stringify({ id: 'x', role: 'system', content: 'regra', createdAt: '2026-12-14T13:00:00.000Z' })]],
    ['sem createdAt', [JSON.stringify({ id: 'x', role: 'student', content: 'Oi' })]],
    ['valor que não é objeto', ['42']],
  ];
  for (const [label, raw] of cases) {
    const redis = new FakeRedis();
    redis.lists.set(PROD_KEY, raw);
    redis.lists.set(OTHER_PROD_KEY, [PROD_RAW[0]!]);
    const { service, gateway } = build(redis);
    logs.length = 0;
    assert.deepEqual(await quiet(() => service.listMessages(SCOPE)), [], `${label}: tela abre vazia, sem erro 500`);
    assert.deepEqual(redis.deleted, [PROD_KEY], `${label}: apaga só a conversa ilegível`);
    assert.ok(logs.some((line) => line.includes('chat.history_reset')), `${label}: registra o reset`);
    const result = await quiet(() => service.sendMessage({ ...SCOPE, questionContext: null, message: 'O que é inércia?' }));
    assert.match(result.assistantMessage.content, /F = m · a/, `${label}: aluno atendido`);
    assert.equal(gateway.inputs.at(-1)!.history.length, 0, `${label}: nada do estado ilegível vai ao modelo`);
    assert.equal(redis.lists.get(PROD_KEY)?.length, 2, `${label}: conversa recomeça limpa`);
    assert.deepEqual(redis.lists.get(OTHER_PROD_KEY), [PROD_RAW[0]], `${label}: outras conversas intactas`);
  }
});

test('campo extra desconhecido (versão futura/anterior) não reseta nem some', async () => {
  const redis = new FakeRedis();
  const withExtra = JSON.stringify({ ...JSON.parse(PROD_RAW[0]!), legacyFlag: true });
  redis.lists.set(PROD_KEY, [withExtra, PROD_RAW[1]!]);
  const { service } = build(redis);
  const listed = await quiet(() => service.listMessages(SCOPE));
  assert.equal(listed.length, 2);
  assert.equal((listed[0] as Record<string, unknown>).legacyFlag, true);
  assert.deepEqual(redis.deleted, []);
});
