import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleStructuralBlocks } from '../document-block-detection.service.js';
import { getBlockEligibility } from '../chunk.service.js';
import { extractQuestionAnswerPairs } from '../flashcard/question-answer-pairs.js';

function setBackendEnv() {
  Object.assign(process.env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '3000', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'k', SUPABASE_SERVICE_ROLE_KEY: 'k', DATABASE_URL: 'postgresql://postgres:password@localhost:5432/test', REDIS_URL: 'redis://localhost:6379', OPENROUTER_API_KEY: 'k', OPENROUTER_EMBEDDING_MODEL: 'e', OPENROUTER_QUESTION_MODEL: 'q', ASAAS_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') });
}

const LAYOUTS: Record<string, string> = {
  'linhas separadas com título': ['Cartoes de estudo - Biologia', 'Pergunta: O que e clorofila?', 'Resposta: Pigmento verde que absorve luz na fotossintese.', 'Pergunta: Onde ocorre a respiracao celular?', 'Resposta: Na mitocondria, produzindo ATP para a celula.', 'Pergunta: O que e DNA?', 'Resposta: Molecula que guarda a informacao genetica dos seres vivos.'].join('\n'),
  'sem título': ['Pergunta: O que e clorofila?', 'Resposta: Pigmento verde que absorve luz na fotossintese.', 'Pergunta: Onde ocorre a respiracao celular?', 'Resposta: Na mitocondria, produzindo ATP para a celula.'].join('\n'),
  'texto corrido': 'Cartoes de estudo - Biologia Pergunta: O que e clorofila? Resposta: Pigmento verde que absorve luz na fotossintese. Pergunta: Onde ocorre a respiracao celular? Resposta: Na mitocondria, produzindo ATP para a celula.',
  'rótulos P:/R:': ['P: O que e clorofila?', 'R: Pigmento verde que absorve luz na fotossintese.', 'P: Onde ocorre a respiracao celular?', 'R: Na mitocondria, produzindo ATP para a celula.', 'P: O que e DNA?', 'R: Molecula que guarda a informacao genetica dos seres vivos.'].join('\n'),
};

for (const [name, text] of Object.entries(LAYOUTS)) {
  test(`material só de Pergunta/Resposta (${name}) gera bloco elegível para chunk e pares extraíveis`, () => {
    const blocks = assembleStructuralBlocks('d', 't', [{ pageNumber: 1, rawContent: text, normalizedContent: text }]);
    assert.ok(blocks.length > 0);
    assert.ok(blocks.every((block) => block.type === 'THEORY' && block.isComplete), JSON.stringify(blocks.map((b) => [b.type, b.incompleteReason])));
    const eligible = blocks.filter((block) => getBlockEligibility({ ...block, id: 'x', topicLinks: [] } as never).eligible);
    assert.ok(eligible.length >= 1, 'ao menos um chunk recuperável (antes: "Nenhum chunk recuperavel")');
    const pairs = eligible.flatMap((block) => extractQuestionAnswerPairs(block.normalizedContent));
    assert.ok(pairs.length >= 2, `pares extraídos: ${pairs.length}`);
  });
}

test('gabarito real em documento sem pares Pergunta/Resposta continua ANSWER_KEY', () => {
  const text = ['Gabarito', '1. A', '2. B', '3. C', '4. D', '5. E'].join('\n');
  const blocks = assembleStructuralBlocks('d', 't', [{ pageNumber: 1, rawContent: text, normalizedContent: text }]);
  assert.ok(blocks.some((block) => block.type === 'ANSWER_KEY'));
});

async function buildService(llm: (calls: number, prompt: string) => unknown, content: string) {
  setBackendEnv();
  const { FlashcardGenerationService } = await import('../flashcard/flashcard-generation.service.js');
  const persisted: unknown[] = []; const maxTokens: Array<number | null | undefined> = []; let calls = 0;
  const service = new FlashcardGenerationService({
    client: { async createStructuredChatCompletion(input: { maxTokens?: number | null; messages: Array<{ content: string }> }) { calls += 1; maxTokens.push(input.maxTokens); return llm(calls, input.messages[1]!.content); } } as never,
    repository: {
      async findFlashcardGenerationChunkIds() { return ['chunk-1']; },
      async findChunkForFlashcardGeneration() { return { id: 'chunk-1', content, status: 'READY', block: { type: 'THEORY' }, document: { teacherId: 't', monitorId: 'm', subjectId: 's' }, topicLinks: [{ topicId: 'topic-1' }] }; },
      async persistFlashcards(rows: unknown[]) { persisted.push(...rows); return { savedCount: rows.length, duplicateCount: 0 }; },
    },
    models: { primary: 'm', fallback: null },
  });
  return { service, persisted, maxTokens, calls: () => calls };
}

const THEORY = 'A fotossintese converte energia luminosa em energia quimica nas plantas. '.repeat(3) + 'A mitocondria realiza a respiracao celular e produz ATP na celula. '.repeat(3);

test('geração envia limite de saída explícito (8192) em vez do padrão que truncava', async () => {
  const { service, maxTokens } = await buildService(() => ({ eligible: false, reason: 'NO_STUDY_VALUE', flashcards: [] }), THEORY);
  await service.generateForChunk('chunk-1');
  assert.deepEqual(maxTokens, [8192]);
});

test('MODEL_OUTPUT_TRUNCATED divide o chunk em lotes e une os cartões em vez de falhar', async () => {
  const { StructuredCompletionError } = await import('../../client/openrouter.client.js');
  const { service, persisted, calls } = await buildService((n, prompt) => {
    if (n === 1) throw new StructuredCompletionError('MODEL_OUTPUT_TRUNCATED', 'limite', { model: 'm', finishReason: 'length' });
    const half = JSON.parse(prompt).content as string;
    const front = half.startsWith('A fotossintese') ? 'O que a fotossintese converte?' : 'O que a mitocondria produz?';
    const evidence = half.startsWith('A fotossintese') ? 'A fotossintese converte energia luminosa em energia quimica nas plantas.' : 'A mitocondria realiza a respiracao celular e produz ATP na celula.';
    return { eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{ front, back: evidence, evidence: [evidence], kind: 'DEFINITION', difficulty: 'EASY', topicId: 'topic-1' }] };
  }, THEORY);
  const result = await service.generateForChunk('chunk-1');
  assert.ok(calls() >= 3, `chamadas: ${calls()}`);
  assert.ok(result.persisted >= 1, JSON.stringify(result));
  assert.ok(persisted.length >= 1);
});

test('truncamento persistente em conteúdo pequeno propaga o erro (sem engolir)', async () => {
  const { StructuredCompletionError } = await import('../../client/openrouter.client.js');
  const { service } = await buildService(() => { throw new StructuredCompletionError('MODEL_OUTPUT_TRUNCATED', 'limite', { model: 'm' }); }, 'Texto curto sobre celulas e energia.');
  await assert.rejects(() => service.generateForChunk('chunk-1'), /limite/);
});
