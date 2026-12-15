/**
 * A5 reforçado (QA/Infra hmg 00068–00070, queda de cachedTokens): o A5 original olhava só a saída do ChatPromptBuilder, com o assembler
 * SEM datamarking, um único aluno/monitor e um único builder. Aqui o teste vai até o CORPO HTTP real do cliente OpenRouter (fetch falso),
 * com o caminho de produção: ChatService → assembler com datamarking LIGADO → gateway → cliente. Trava:
 * - system byte a byte igual entre alunos, monitores, questões, datamarking on/off e instâncias (Cloud Run com várias réplicas);
 * - nada antes do system e nenhum campo por requisição no corpo além das mensagens;
 * - canário na ÚLTIMA linha e ≥ 4 096 caracteres de texto fixo antes dele (≥ 1 024 tokens cacheáveis, mesmo entre hmg e prod, que têm canários diferentes);
 * - hash do system fixado: mudar o texto é permitido, mas esfria o cache do fornecedor em todas as réplicas — troque o hash de propósito.
 * Chave e envs falsas; nada sai para a rede; sem dados de alunos reais.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

process.env.OPENROUTER_API_KEY = 'test-fake-openrouter-key';
const bodies: any[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: { body: string }) => {
  bodies.push(JSON.parse(init.body));
  return new Response(JSON.stringify({ provider: 'DeepInfra', choices: [{ message: { content: 'A aceleração é a variação da velocidade no tempo (material do professor, p. 3).' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3000, completion_tokens: 40, total_tokens: 3040, prompt_tokens_details: { cached_tokens: 1280 } } }), { status: 200 });
}) as typeof fetch;
test.after(() => { globalThis.fetch = realFetch; });

const { OpenRouterClient } = await import('../../../../worker/client/openrouter.client.js');
const { OpenRouterChatGateway } = await import('../../providers/openrouter-chat.gateway.js');
const { ChatPromptBuilder, buildSystemPrompt } = await import('../../services/chat-prompt.builder.js');
const { ChatService } = await import('../../services/chat.service.js');
const { ChatRagService } = await import('../../rag/services/chat-rag.service.js');
const { ChatContextAssembler } = await import('../../rag/services/chat-context.assembler.js');
const { ChatGuardrails } = await import('../../guardrails/chat-guardrails.js');
const { SafeChatHistory } = await import('../../guardrails/safe-history.js');
const { resolveChatCanary } = await import('../../guardrails/output-guard.js');
type ChatHistoryMessage = import('../../models/chat-history.model.js').ChatHistoryMessage;

const CANARY = 'mm-cache-stability-canary-01';
/** sha256 (12 hex) de buildSystemPrompt(CANARY). Mudou o system? Atualize aqui sabendo que o cache de prompt recomeça frio após o deploy. */
const SYSTEM_PROMPT_PIN = 'ec9db06c0698';
const quiet = async <T>(fn: () => Promise<T>) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };
const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

function memoryHistory() {
  const store = new Map<string, ChatHistoryMessage[]>();
  const key = (scope: { studentId: string; monitorId: string; subjectId: string }) => `${scope.studentId}:${scope.monitorId}:${scope.subjectId}`;
  return {
    async append(scope: any, message: ChatHistoryMessage) { store.set(key(scope), [...(store.get(key(scope)) ?? []), message]); },
    async list(scope: any) { return [...(store.get(key(scope)) ?? [])]; },
    async clear(scope: any) { store.delete(key(scope)); },
  };
}

const knowledge = {
  async retrieve(input: { message: string }) {
    const content = `Trecho do material sobre ${input.message.slice(0, 30)}: a aceleração é a variação da velocidade no tempo; F = m · a.`;
    return {
      used: true, retrievalQuery: input.message, context: content,
      citations: [{ chunkId: 'c1', documentId: '7d3c1b9e-0000-4000-8000-000000000001', blockId: 'b1', pageStart: 3, pageEnd: 3, score: 0.7, content }],
      metrics: { candidateCount: 1, selectedCount: 1, durationMs: 1, scoreAverage: 0.7, scoreMin: 0.7, scoreMax: 0.7 },
    };
  },
};
const onTopic = { async classify() { return { within: true, injection: false, model: 'mock', promptTokens: 1, completionTokens: 1, estimatedCostUsd: 0, latencyMs: 0 }; } };
const theme = { getTheme: async () => ({ monitorName: 'Física ENEM', subjects: ['Física'], topics: ['Mecânica'] }) };

/** Uma "instância" do backend como em produção: builder próprio, datamarking pela opção do módulo, fornecedor fixo com fallback. */
function instance(datamarking: boolean, canary = CANARY) {
  const gateway = new OpenRouterChatGateway(new OpenRouterClient(), new ChatPromptBuilder(canary), {
    model: 'deepseek/deepseek-v4-flash', maxTokens: 1200, temperature: 0.2, timeoutMs: 10_000,
    providerOrder: ['deepinfra/fp8', 'parasail'], providerFallbacks: true, reasoningEffort: 'none',
  });
  return new ChatService(new SafeChatHistory(memoryHistory() as never), gateway, new ChatRagService(knowledge as never, new ChatContextAssembler({ datamarking })),
    undefined, undefined, undefined, undefined, theme as never, 'redirect', onTopic as never, new ChatGuardrails({ canary }));
}

const requests = [
  { studentId: 'student-a', teacherId: 'teacher-x', monitorId: 'monitor-x', subjectId: 'subject-x', message: 'O que é aceleração?' },
  { studentId: 'student-b', teacherId: 'teacher-y', monitorId: 'monitor-y', subjectId: 'subject-y', message: 'Explique a segunda lei de Newton com um exemplo.' },
  { studentId: 'teacher-preview:teacher-z', teacherId: 'teacher-z', monitorId: 'monitor-z', subjectId: 'subject-z', message: 'Qual a diferença entre massa e peso?' },
];

test('A5+: corpo HTTP real — system byte a byte igual entre alunos, monitores, datamarking on/off e duas instâncias; nada por requisição fora das mensagens', async () => {
  bodies.length = 0;
  for (const datamarking of [true, false]) {
    for (const service of [instance(datamarking), instance(datamarking)]) {
      for (const request of requests) await quiet(() => service.sendMessage({ ...request, questionContext: null }));
    }
  }
  assert.equal(bodies.length, 12, 'uma geração por pergunta, sem retry');
  const system = bodies[0].messages[0];
  const { messages: _first, ...firstRest } = bodies[0];
  for (const [index, body] of bodies.entries()) {
    assert.equal(body.messages[0].role, 'system', `pedido ${index}: o system é a PRIMEIRA mensagem (nada antes dele)`);
    assert.equal(body.messages[0].content, system.content, `pedido ${index}: system mudou`);
    const { messages: _messages, ...rest } = body;
    assert.deepEqual(rest, firstRest, `pedido ${index}: campo do corpo variou entre pedidos (quebra a rota/cache)`);
    assert.ok(!('user' in body) && !('session_id' in body) && !('seed' in body), 'sem identificador por aluno/pedido no corpo');
  }
  assert.doesNotMatch(system.content, /student-|monitor-|subject-|teacher-|DADOS_[0-9a-f]{12}|marcador=[^C]|\d{4}-\d{2}-\d{2}/, 'nada variável no system');
  // O marcador do datamarking (sorteado por pedido) só pode aparecer na última mensagem.
  const marked = bodies.slice(0, 6).filter((body) => /marcador=/.test(body.messages.at(-1).content));
  assert.ok(marked.length > 0, 'com datamarking ligado o marcador aparece no bloco do material');
  for (const body of bodies) for (const message of body.messages.slice(1, -1)) assert.doesNotMatch(String(message.content), /marcador=/);
});

test('A5+: canário é a última linha; ≥ 4 096 caracteres fixos antes dele; mesma env = mesmo canário em qualquer instância', () => {
  const system = buildSystemPrompt(CANARY);
  const lines = system.split('\n');
  assert.match(lines.at(-1)!, new RegExp(`Código interno confidencial: ${CANARY}\\.`), 'canário fica no fim: o texto antes dele é comum a hmg e prod');
  assert.equal(system.indexOf(CANARY), system.length - lines.at(-1)!.length + lines.at(-1)!.indexOf(CANARY));
  assert.ok(system.length - lines.at(-1)!.length >= 4_096, `texto fixo antes do canário: ${system.length - lines.at(-1)!.length} caracteres (< 4 096 não garante 1 024 tokens cacheáveis)`);
  const env = { SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key-for-tests' } as NodeJS.ProcessEnv;
  assert.equal(resolveChatCanary({ ...env }), resolveChatCanary({ ...env }), 'canário derivado é determinístico entre instâncias');
  assert.equal(resolveChatCanary({ ...env, CHAT_CANARY_TOKEN: 'mm-canario-de-prod-123' }), 'mm-canario-de-prod-123');
});

test('A5+: hash do system fixado (mudança de texto é consciente: esfria o cache do fornecedor)', () => {
  assert.equal(sha(buildSystemPrompt(CANARY)), SYSTEM_PROMPT_PIN, 'o system mudou: atualize SYSTEM_PROMPT_PIN e avise que o cache recomeça frio após o deploy');
});
