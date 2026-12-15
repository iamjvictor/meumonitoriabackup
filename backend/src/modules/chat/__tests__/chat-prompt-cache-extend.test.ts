/**
 * CHAT_PROMPT_CACHE_EXTEND (proposta 15/12, hmg 00072: cache 1/12 numa conversa). Medido no DeepInfra: o cache de prefixo só pega quando o pedido novo
 * CONTÉM o pedido anterior inteiro; com o RAG montado do turno anterior trocado pela pergunta crua, o prefixo do histórico nunca é aproveitado.
 * Trava: com a flag ligada, o corpo HTTP de cada turno começa exatamente com as mensagens do turno anterior; a tela nunca recebe o texto montado;
 * trecho de curso restrito (R10) não é guardado. Fetch falso, chave e envs falsas, sem dados de alunos reais.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

process.env.OPENROUTER_API_KEY = 'test-fake-openrouter-key';
const bodies: any[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: { body: string }) => {
  bodies.push(JSON.parse(init.body));
  return new Response(JSON.stringify({ provider: 'DeepInfra', choices: [{ message: { content: `Resposta ${bodies.length}: a aceleração é a variação da velocidade (material do professor, p. 3).` }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }), { status: 200 });
}) as typeof fetch;
test.after(() => { globalThis.fetch = realFetch; });

const { OpenRouterClient } = await import('../../../worker/client/openrouter.client.js');
const { OpenRouterChatGateway } = await import('../providers/openrouter-chat.gateway.js');
const { ChatPromptBuilder } = await import('../services/chat-prompt.builder.js');
const { ChatService } = await import('../services/chat.service.js');
const { ChatRagService } = await import('../rag/services/chat-rag.service.js');
const { ChatContextAssembler } = await import('../rag/services/chat-context.assembler.js');
const { ChatGuardrails } = await import('../guardrails/chat-guardrails.js');
const { SafeChatHistory } = await import('../guardrails/safe-history.js');

const quiet = async <T>(fn: () => Promise<T>) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };
const SCOPE = { studentId: 'aluno-teste', teacherId: 'prof-teste', monitorId: 'monitor-teste', subjectId: 'materia-teste', questionContext: null };

function build(extend: boolean, restricted = false) {
  const stored: any[] = [];
  const history = { async append(_s: unknown, m: any) { stored.push(m); }, async list() { return stored.map((m) => JSON.parse(JSON.stringify(m))); }, async clear() { stored.length = 0; } };
  const knowledge = { async retrieve(input: { message: string }) {
    const content = `Trecho sobre ${input.message}: força resultante = massa × aceleração.`;
    return { used: true, restricted, retrievalQuery: input.message, context: content, citations: [{ chunkId: `c-${input.message}`, documentId: '7d3c1b9e-0000-4000-8000-000000000001', blockId: null, pageStart: 3, pageEnd: 3, score: 0.7, content }], metrics: { candidateCount: 1, selectedCount: 1, durationMs: 1, scoreAverage: 0.7, scoreMin: 0.7, scoreMax: 0.7 } };
  } };
  const gateway = new OpenRouterChatGateway(new OpenRouterClient(), new ChatPromptBuilder('mm-cache-extend-canary'), { model: 'deepseek/deepseek-v4-flash', maxTokens: 1200, temperature: 0.2, timeoutMs: 10_000, providerOrder: ['deepinfra/fp8'], reasoningEffort: 'none' });
  const onTopic = { async classify() { return { within: true, injection: false, model: 'mock', promptTokens: 1, completionTokens: 1, estimatedCostUsd: 0, latencyMs: 0 }; } };
  const service = new ChatService(new SafeChatHistory(history as never), gateway, new ChatRagService(knowledge as never, new ChatContextAssembler({ datamarking: true })),
    undefined, undefined, undefined, undefined, { getTheme: async () => ({ monitorName: 'Física', subjects: ['Física'], topics: ['Mecânica'] }) } as never, 'redirect', onTopic as never, new ChatGuardrails({ canary: 'mm-cache-extend-canary' }), extend);
  return { service, stored };
}
const isPrefix = (previous: any[], next: any[]) => JSON.stringify(next.slice(0, previous.length)) === JSON.stringify(previous);

test('ligado: cada pedido começa com o pedido anterior inteiro (extensão estrita do prefixo)', async () => {
  bodies.length = 0;
  const { service } = build(true);
  for (const message of ['O que é aceleração?', 'E a segunda lei de Newton?', 'Dá um exemplo com números?']) await quiet(() => service.sendMessage({ ...SCOPE, message }));
  assert.equal(bodies.length, 3);
  assert.ok(isPrefix(bodies[0].messages, bodies[1].messages), 'turno 2 contém o turno 1 inteiro');
  assert.ok(isPrefix(bodies[1].messages, bodies[2].messages), 'turno 3 contém o turno 2 inteiro');
  assert.match(bodies[2].messages[1].content, /\[DÚVIDA ATUAL DO ALUNO\]\nO que é aceleração\?/, 'histórico leva o texto montado do turno');
});

test('desligado (padrão): histórico com a pergunta crua — o pedido anterior NÃO é prefixo do seguinte (comportamento de hoje)', async () => {
  bodies.length = 0;
  const { service, stored } = build(false);
  for (const message of ['O que é aceleração?', 'E a segunda lei de Newton?']) await quiet(() => service.sendMessage({ ...SCOPE, message }));
  assert.equal(isPrefix(bodies[0].messages, bodies[1].messages), false);
  assert.equal(bodies[1].messages[1].content, 'O que é aceleração?');
  assert.ok(stored.every((message) => message.modelContent === undefined), 'nada extra no Redis');
});

test('a tela nunca recebe o texto montado; trecho de curso restrito não é guardado', async () => {
  const { service, stored } = build(true);
  await quiet(() => service.sendMessage({ ...SCOPE, message: 'O que é aceleração?' }));
  assert.ok(stored[0].modelContent, 'guardado no servidor');
  const listed = await service.listMessages(SCOPE as never);
  assert.ok(listed.every((message: any) => !('modelContent' in message)));
  const restricted = build(true, true);
  await quiet(() => restricted.service.sendMessage({ ...SCOPE, message: 'O que é aceleração?' }));
  assert.equal(restricted.stored[0].modelContent, undefined);
});
