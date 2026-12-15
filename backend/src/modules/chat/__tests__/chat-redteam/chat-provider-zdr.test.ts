/**
 * Privacidade (Infra, hmg 00068): toda chamada que leva dado do aluno vai só a fornecedor ZDR com data_collection=deny.
 * Verifica o CORPO HTTP real do cliente OpenRouter (fetch falso) nos 3 tipos de chamada: geração, classificador/checagem e embedding.
 * Chave e envs são falsas; nada sai para a rede.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

process.env.OPENROUTER_API_KEY = 'test-fake-openrouter-key';
const bodies: { url: string; body: any }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string, init: { body: string }) => {
  const body = JSON.parse(init.body);
  bodies.push({ url: String(url), body });
  if (String(url).endsWith('/embeddings')) {
    return new Response(JSON.stringify({ provider: 'PrimeIntellect', data: body.input.map((_: unknown, index: number) => ({ index, embedding: new Array(2048).fill(0.01) })), usage: { prompt_tokens: 3, total_tokens: 3 } }), { status: 200 });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: '{"reason":"estudo","scope":"on","injection":false}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }), { status: 200 });
}) as typeof fetch;
test.after(() => { globalThis.fetch = realFetch; });

const { zdrProviderPreferences } = await import('../../../../config/openrouter-provider.js');
const { OpenRouterClient } = await import('../../../../worker/client/openrouter.client.js');
const { OpenRouterTopicClassifier } = await import('../../services/chat-topic-classifier.js');
const { OpenRouterChatGateway } = await import('../../providers/openrouter-chat.gateway.js');
const { ChatPromptBuilder } = await import('../../services/chat-prompt.builder.js');
const { KnowledgeRetrievalChatProvider } = await import('../../rag/providers/knowledge-retrieval-chat.provider.js');
const quiet = async <T>(fn: () => Promise<T>) => { const l = console.log; const w = console.warn; console.log = () => {}; console.warn = () => {}; try { return await fn(); } finally { console.log = l; console.warn = w; } };
const isZdr = (provider: any) => provider?.zdr === true && provider?.data_collection === 'deny';

test('env vazia → só ZDR + deny, sem ordem; com ordem → ordem fixa, e com fallback o failover não sai da lista', () => {
  assert.deepEqual(zdrProviderPreferences({ order: [] }), { zdr: true, data_collection: 'deny' });
  assert.deepEqual(zdrProviderPreferences(), { zdr: true, data_collection: 'deny' });
  assert.deepEqual(zdrProviderPreferences({ order: ['deepinfra/fp8'] }), { zdr: true, data_collection: 'deny', order: ['deepinfra/fp8'], allow_fallbacks: false });
  assert.deepEqual(zdrProviderPreferences({ order: [' primeintellect ', 'deepinfra'], allowFallbacks: true }), { zdr: true, data_collection: 'deny', order: ['primeintellect', 'deepinfra'], allow_fallbacks: true, only: ['primeintellect', 'deepinfra'] });
});

test('classificador e checagem de saída (R7): corpo HTTP com provider ZDR + deny (env vazia: sem ordem; com env: ordem)', async () => {
  for (const order of [[], ['deepinfra/fp8']]) {
    bodies.length = 0;
    const classifier = new OpenRouterTopicClassifier(new OpenRouterClient(), { model: 'mistralai/mistral-small-3.2-24b-instruct', timeoutMs: 1000, priceInPerMillion: 0, priceOutPerMillion: 0, reasoningEffort: null, provider: zdrProviderPreferences({ order }) });
    await quiet(() => classifier.classify({ monitorName: 'M', subjects: ['Física'], message: 'O que é força?' }));
    await quiet(() => classifier.checkAnswer({ message: 'O que é força?', answer: 'Força é massa vezes aceleração.' }).catch(() => undefined));
    assert.equal(bodies.length, 2);
    for (const { body } of bodies) {
      assert.ok(isZdr(body.provider), JSON.stringify(body.provider));
      if (order.length) assert.deepEqual(body.provider.order, order); else assert.equal(body.provider.order, undefined);
      assert.equal(body.reasoning, undefined, 'mistral sem campo reasoning');
    }
  }
});

test('geração principal: corpo HTTP com provider ZDR + deny e a ordem fixa (deepinfra/fp8)', async () => {
  bodies.length = 0;
  const gateway = new OpenRouterChatGateway(new OpenRouterClient(), new ChatPromptBuilder('mm-zdr-test-canary'), { model: 'deepseek/deepseek-v4-flash', maxTokens: 100, temperature: 0.2, timeoutMs: 1000, providerOrder: ['deepinfra/fp8'], reasoningEffort: 'none' });
  await quiet(() => gateway.generate({ message: 'O que é força?', history: [], questionContext: null } as never));
  assert.equal(bodies.length, 1);
  assert.ok(isZdr(bodies[0]!.body.provider)); assert.deepEqual(bodies[0]!.body.provider.order, ['deepinfra/fp8']);
});

test('geração principal com CHAT_AI_PROVIDER_ORDER vazio: ainda ZDR + deny, sem ordem (privacidade por padrão)', async () => {
  bodies.length = 0;
  const gateway = new OpenRouterChatGateway(new OpenRouterClient(), new ChatPromptBuilder('mm-zdr-test-canary'), { model: 'qwen/qwen3-30b-a3b', maxTokens: 100, temperature: 0.2, timeoutMs: 1000 });
  await quiet(() => gateway.generate({ message: 'O que é força?', history: [], questionContext: null } as never));
  assert.deepEqual(bodies[0]!.body.provider, { data_collection: 'deny', zdr: true });
});

test('modelo sem endpoint ZDR: a geração FALHA com log claro, sem tentar outro fornecedor fora da política', async () => {
  const previous = globalThis.fetch; let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return new Response(JSON.stringify({ error: { message: 'No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy', code: 404 } }), { status: 404 }); }) as typeof fetch;
  const errors: string[] = [];
  const err = console.error; console.error = (...args: unknown[]) => { errors.push(JSON.stringify(args)); };
  try {
    const gateway = new OpenRouterChatGateway(new OpenRouterClient(), new ChatPromptBuilder('mm-zdr-test-canary'), { model: 'vendor/sem-zdr', maxTokens: 100, temperature: 0.2, timeoutMs: 1000 });
    await assert.rejects(() => quiet(() => gateway.generate({ message: 'O que é força?', history: [], questionContext: null } as never)));
  } finally { console.error = err; globalThis.fetch = previous; }
  assert.ok(errors.some((line) => line.includes('monitor.openrouter_zdr_no_endpoint') && line.includes('vendor/sem-zdr')), 'log claro');
  assert.ok(calls >= 1);
});

test('embedding (texto da busca): corpo HTTP com ZDR + deny, ordem padrão primeintellect→deepinfra sem nebius, e o log traz o fornecedor (sem texto)', async () => {
  bodies.length = 0;
  const lines: string[] = [];
  const log = console.log; console.log = (...args: unknown[]) => { lines.push(JSON.stringify(args)); };
  try { await new OpenRouterClient().createEmbeddings(['texto secreto da busca do aluno'], { timeoutMs: 1000 }); } finally { console.log = log; }
  const { body } = bodies[0]!;
  assert.ok(isZdr(body.provider));
  assert.deepEqual(body.provider.order, ['primeintellect', 'deepinfra']); assert.deepEqual(body.provider.only, ['primeintellect', 'deepinfra']);
  assert.ok(!JSON.stringify(body.provider).includes('nebius'));
  const completed = lines.find((line) => line.includes('monitor.embedding_request_completed'))!;
  assert.match(completed, /"provider":"PrimeIntellect"/);
  assert.ok(!lines.some((line) => line.includes('texto secreto')), 'texto do aluno nunca vai ao log');
});

test('embedding do chat: 1ª tentativa usa o timeout configurado (3 s pela env), depois 3 s e 2,5 s', async () => {
  const budgets: number[] = [];
  const embeddings = { async createEmbeddings(_input: string[], options: { timeoutMs?: number }) { budgets.push(options.timeoutMs!); const error = new Error('timeout'); error.name = 'EMBEDDING_TIMEOUT'; throw error; } };
  const retrieval = { async search() { return { items: [] }; } };
  const provider = new KnowledgeRetrievalChatProvider(embeddings as never, retrieval as never, undefined, { embeddingTimeoutsMs: [3_000, 3_000, 2_500] });
  await quiet(() => provider.retrieve({ message: 'O que é força?', history: [], questionContext: null, studentId: 'student-1', teacherId: 'teacher-1', monitorId: 'monitor-1', subjectId: 'subject-1', topicId: 'topic-1', questionDocumentId: 'document-question-1', questionBlockId: 'block-question-1' } as never).catch(() => undefined));
  assert.deepEqual(budgets, [3_000, 3_000, 2_500]);
});
