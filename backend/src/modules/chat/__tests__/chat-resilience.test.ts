import assert from 'node:assert/strict';
import test from 'node:test';
import { KnowledgeRetrievalChatProvider } from '../rag/providers/knowledge-retrieval-chat.provider.js';
import { ChatQueryBuilder, MAX_QUERY_CHARS } from '../rag/services/chat-query.builder.js';
import { OpenRouterChatGateway } from '../providers/openrouter-chat.gateway.js';
import { ChatService } from '../services/chat.service.js';
import { ChatRagService } from '../rag/services/chat-rag.service.js';
import { isTransientError, sanitizeErrorForLog, withTransientRetry } from '../transient-retry.js';
import { StructuredCompletionError } from '../../../worker/client/openrouter.client.js';
import type { ChatHistoryMessage, ChatHistoryScope } from '../models/chat-history.model.js';
import type { ChatHistoryPort } from '../ports/chat-history.port.js';
import type { ChatGenerationPort } from '../ports/chat-generation.port.js';
import type { ChatGenerationInput } from '../models/chat-generation.model.js';

const citation = { chunkId: 'c1', documentId: 'd1', blockId: null, pageStart: 1, pageEnd: 1, content: 'trecho', similarity: 0.6, fusedScore: 0.6, headings: [], pages: [1], engine: 'x', visualAssetIds: [], sourceCourseId: null };
const ragInput = (message: string, history: Array<{ role: 'student' | 'assistant'; content: string }> = []) => ({
  message, requestId: 'req-1', history: history.map((h, i) => ({ id: `h${i}`, createdAt: '2026-12-15T10:00:00Z', ...h })) as never, questionContext: null,
  studentId: '3f1c2a52-9b1e-4d1c-8d63-0a1b2c3d4e5f', teacherId: 't', monitorId: 'm', subjectId: 's', topicId: null,
});
const captureLogs = async <T>(fn: () => Promise<T>) => {
  const lines: string[] = []; const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')); };
  try { return { result: await fn(), logs: lines }; } finally { console.log = original; }
};
const embeddings = { createEmbeddings: async () => [[0.1, 0.2, 0.3]] };

test('consulta da busca: teto de 500 caracteres, pergunta atual + resumo curto (nunca o histórico inteiro)', () => {
  const long = 'x'.repeat(900);
  const { query } = new ChatQueryBuilder().build(ragInput('Como calcular a área de um triângulo?', [{ role: 'student', content: long }, { role: 'assistant', content: long }]) as never);
  assert.ok(query.length <= MAX_QUERY_CHARS && MAX_QUERY_CHARS === 500, `${query.length}`);
  assert.match(query, /\[DÚVIDA ATUAL\]\nComo calcular a área de um triângulo\?/); assert.match(query, /\[CONTEXTO RECENTE\]/); assert.ok(!query.includes('x'.repeat(200)), 'histórico longo é cortado');
  const huge = new ChatQueryBuilder().build(ragInput('pergunta '.repeat(300)) as never).query; assert.ok(huge.length <= 500);
});

test('busca: 1 retry rápido só para erro transitório (queda do pooler/rede); erro permanente não é repetido', async () => {
  let calls = 0; const waits: number[] = [];
  const flaky = { search: async () => { calls += 1; if (calls === 1) throw Object.assign(new Error('Connection terminated due to connection timeout'), { code: 'EMAXCONNSESSION' }); return { citations: [citation], candidates: [citation] }; } };
  const provider = new KnowledgeRetrievalChatProvider(embeddings as never, flaky as never);
  const started = Date.now(); const { result } = await captureLogs(() => provider.retrieve(ragInput('Como calcular o pH?') as never));
  assert.equal(calls, 2); assert.equal(result.used, true); assert.ok(Date.now() - started >= 250, 'espera ~300 ms antes do retry'); void waits;
  let permanent = 0; const bad = new KnowledgeRetrievalChatProvider(embeddings as never, { search: async () => { permanent += 1; throw Object.assign(new Error('syntax error at or near'), { code: '42601' }); } } as never);
  const failed = (await captureLogs(() => bad.retrieve(ragInput('Como calcular o pH?') as never))).result;
  assert.equal(permanent, 1, 'erro permanente: 1 tentativa, sem retry'); assert.equal(failed.used, false); assert.equal(failed.retrievalFailed, true);
});

test('busca que falha de vez: loga tipo, código e mensagem sanitizada (sem a pergunta, UUID ou e-mail do aluno); o catch deixou de ser vazio', async () => {
  const studentText = 'Minha dúvida íntima sobre o boleto da Maria Silva maria@exemplo.com';
  const search = async () => { throw Object.assign(new Error(`Raw query failed. Code: \`57014\`. Message: \`canceling statement due to statement timeout\` ${studentText} 3f1c2a52-9b1e-4d1c-8d63-0a1b2c3d4e5f`), { name: 'PrismaClientKnownRequestError', code: 'P2010' }); };
  const provider = new KnowledgeRetrievalChatProvider(embeddings as never, { search } as never);
  const { result, logs } = await captureLogs(() => provider.retrieve(ragInput(studentText) as never));
  assert.equal(result.retrievalFailed, true);
  const entry = logs.find((l) => l.includes('chat.rag_retrieval_error')); assert.ok(entry, 'erro logado');
  assert.match(entry!, /PrismaClientKnownRequestError/); assert.match(entry!, /P2010/); assert.match(entry!, /canceling statement due to statement timeout/);
  const all = logs.join('\n'); for (const secret of ['Maria Silva', 'maria@exemplo.com', '3f1c2a52-9b1e', 'boleto', 'dúvida íntima']) assert.ok(!all.includes(secret), `vazou: ${secret}`);
  assert.deepEqual(sanitizeErrorForLog(new Error('falha para user a@b.co id 12345678901')).errorMessage, 'falha para user <email> id <n>');
});

test('transitório × permanente: classificação dos erros', () => {
  for (const e of [new TypeError('fetch failed'), Object.assign(new Error('x'), { code: 'EMAXCONNSESSION' }), Object.assign(new Error('x'), { code: 'P1001' }), new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 503 }),
    new StructuredCompletionError('EMPTY_RESPONSE', 'x', { model: 'm' }), new StructuredCompletionError('MODEL_OUTPUT_TRUNCATED', 'x', { model: 'm' })]) assert.equal(isTransientError(e), true);
  for (const e of [new StructuredCompletionError('RATE_LIMITED', 'x', { model: 'm', statusCode: 429 }), new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 429 }), new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 400 }), Object.assign(new Error('x'), { code: '42601' }), new Error('erro de lógica'), null]) assert.equal(isTransientError(e), false);
});

// ---- geração: retry e finish_reason ----
const gatewayWith = (script: Array<() => unknown>, calls: any[] = []) => {
  const client = { createChatCompletion: async (input: any) => { calls.push(input); const step = script.shift()!; const value = step(); if (value instanceof Error) throw value; return value; } };
  return { gateway: new OpenRouterChatGateway(client as never, undefined, { model: 'm', maxTokens: 600, temperature: 0.2, timeoutMs: 30_000 }), calls };
};
const genInput = { message: 'Como calcular o pH?', history: [], questionContext: null, monitorId: 'm', subjectId: 's', studentId: 's', teacherId: 't' } as never;
const ok = () => ({ content: 'Resposta pronta', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });

test('geração: 1 retry para 5xx, resposta vazia e erro de rede; erro 4xx não é repetido', async () => {
  for (const first of [() => new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 503 }), () => new StructuredCompletionError('EMPTY_RESPONSE', 'x', { model: 'm' }), () => new TypeError('fetch failed')]) {
    const { gateway, calls } = gatewayWith([first, ok]); const { result } = await captureLogs(() => gateway.generate(genInput));
    assert.equal(result.content, 'Resposta pronta'); assert.equal(calls.length, 2); assert.equal(calls[1].maxTokens, 600);
  }
  const { gateway, calls } = gatewayWith([() => new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 400 }), ok]);
  await assert.rejects(() => captureLogs(() => gateway.generate(genInput)), /Não foi possível gerar/); assert.equal(calls.length, 1);
  const twice = gatewayWith([() => new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 502 }), () => new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 502 })]);
  await assert.rejects(() => captureLogs(() => twice.gateway.generate(genInput))); assert.equal(twice.calls.length, 2, 'só UM retry');
});

test('geração truncada (raciocínio consumiu o max_tokens): a 2ª tentativa dobra o limite e baixa o esforço de raciocínio', async () => {
  const truncated = () => new StructuredCompletionError('MODEL_OUTPUT_TRUNCATED', 'x', { model: 'm', finishReason: 'length', completionTokens: 600, reasoningTokens: 598 });
  const { gateway, calls } = gatewayWith([truncated, ok]); const { result } = await captureLogs(() => gateway.generate(genInput));
  assert.equal(result.content, 'Resposta pronta'); assert.equal(calls[0].maxTokens, 600); assert.equal(calls[0].reasoningEffort, undefined); assert.equal(calls[1].maxTokens, 1200); assert.equal(calls[1].reasoningEffort, 'low');
  const capped = gatewayWith([truncated, ok], []); (capped.gateway as any).config.maxTokens = 2500; await captureLogs(() => capped.gateway.generate(genInput)); assert.equal(capped.calls[1].maxTokens, 3000);
});

// ---- serviço: fail-open da busca ----
class History implements ChatHistoryPort { messages: ChatHistoryMessage[] = []; async append(_s: ChatHistoryScope, m: ChatHistoryMessage) { this.messages.push(m); } async list() { return this.messages; } async clear() {} }
class Gateway implements ChatGenerationPort { calls: ChatGenerationInput[] = []; async generate(input: ChatGenerationInput) { this.calls.push(input); return { content: `ok: ${input.message}` }; } }
const failedKnowledge = { async retrieve(input: { message: string }) { return { used: false, retrievalFailed: true, retrievalQuery: input.message, context: '', citations: [], metrics: { candidateCount: 0, selectedCount: 0, durationMs: 1 } }; } };
const noMatchKnowledge = { async retrieve(input: { message: string }) { return { used: false, retrievalQuery: input.message, context: '', citations: [], metrics: { candidateCount: 0, selectedCount: 0, durationMs: 1 } }; } };
const scope = { studentId: 's1', teacherId: 't1', monitorId: 'm1', subjectId: 'sub1', questionContext: null };
const build = (knowledge: unknown) => { const history = new History(); const gateway = new Gateway(); return { history, gateway, service: new ChatService(history, gateway, new ChatRagService(knowledge as never)) }; };

test('busca falhou de vez numa dúvida do tema ("Como calcular mol e massa molar?"): responde sem material em vez de bloquear com 503', async () => {
  for (const message of ['Como calcular mol e massa molar?', 'Explique a segunda lei de Newton', 'Qual a diferença entre soluto e solvente?']) {
    const { gateway, service } = build(failedKnowledge); const { result, logs } = await captureLogs(() => service.sendMessage({ ...scope, message }));
    assert.equal(gateway.calls.length, 1, message); assert.match(result.assistantMessage.content, /^ok:/);
    const failOpen = logs.filter((l) => l.includes('chat.retrieval_fail_open')); assert.equal(failOpen.length, 1); assert.match(failOpen[0]!, /chat_retrieval_fail_open/);
  }
});

test('material OBRIGATÓRIO continua bloqueando quando a busca falha (anexo/questão/flashcard/imagem ou pedido que cita o material); sem trecho correspondente mantém o bloqueio de antes', async () => {
  for (const message of ['Explique o enunciado da apostila', 'Resuma o capítulo 3 do material', 'O gabarito da questão confere?']) {
    const { gateway, service } = build(failedKnowledge);
    await assert.rejects(() => captureLogs(() => service.sendMessage({ ...scope, message })), /CHAT_MATERIAL_UNAVAILABLE/); assert.equal(gateway.calls.length, 0, message);
  }
  const image = build(failedKnowledge); await assert.rejects(() => captureLogs(() => image.service.sendMessage({ ...scope, message: 'Veja a imagem', imageAttachmentIds: ['11111111-1111-4111-8111-111111111111'] })), /CHAT_MATERIAL_UNAVAILABLE/);
  const noMatch = build(noMatchKnowledge); await assert.rejects(() => captureLogs(() => noMatch.service.sendMessage({ ...scope, message: 'Como calcular mol e massa molar?' })), /CHAT_MATERIAL_UNAVAILABLE/);
});

test('retry transitório genérico: espera ~300 ms e só repete uma vez', async () => {
  let n = 0; const waits: number[] = [];
  const value = await withTransientRetry(async () => { n += 1; if (n === 1) throw new TypeError('fetch failed'); return 'ok'; }, { wait: async (ms) => { waits.push(ms); } });
  assert.equal(value, 'ok'); assert.deepEqual(waits, [300]);
});

test('429 do OpenRouter não é repetido (retry pioraria o limite); 5xx, rede e resposta vazia/truncada continuam com 1 retry', async () => {
  for (const [error, expectedCalls] of [[new StructuredCompletionError('RATE_LIMITED', 'x', { model: 'm', statusCode: 429 }), 1], [new StructuredCompletionError('PROVIDER_ERROR', 'x', { model: 'm', statusCode: 503 }), 2], [new TypeError('fetch failed'), 2], [new StructuredCompletionError('EMPTY_RESPONSE', 'x', { model: 'm' }), 2], [new StructuredCompletionError('MODEL_OUTPUT_TRUNCATED', 'x', { model: 'm' }), 2]] as const) {
    let n = 0; await assert.rejects(() => withTransientRetry(async () => { n += 1; throw error; }, { wait: async () => undefined }));
    assert.equal(n, expectedCalls, String((error as { code?: string }).code ?? error));
  }
});
