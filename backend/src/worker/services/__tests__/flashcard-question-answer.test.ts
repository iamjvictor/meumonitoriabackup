import assert from 'node:assert/strict';
import test from 'node:test';
import { extractQuestionAnswerPairs } from '../flashcard/question-answer-pairs.js';
import { mapDocumentWarning } from '../../../modules/documents/document-error-message.js';

// Texto extraído do fixture-flashcards.pdf do QA 2 (uma só linha, como o PDF.js entrega).
const QA_TEXT = 'Cartoes de estudo - Biologia (fixture QA) Pergunta: O que e clorofila? Resposta: Pigmento verde que absorve luz na fotossintese. Pergunta: Onde ocorre a respiracao celular? Resposta: Nas mitocondrias. Pergunta: O que e fotolise da agua? Resposta: Quebra da molecula de agua na etapa fotoquimica, liberando O2 Pergunta: Qual o produto do Ciclo de Calvin? Resposta: Glicose (C6H12O6). Pergunta: O que controla a membrana plasmatica? Resposta: A entrada e saida de substancias da celula.';
const THEORY_TEXT = 'A fotossintese converte energia luminosa em energia quimica nas plantas. A mitocondria realiza a respiracao celular e produz ATP na celula.';

function setBackendEnv() {
  Object.assign(process.env, { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '3000', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'k', SUPABASE_SERVICE_ROLE_KEY: 'k', DATABASE_URL: 'postgresql://postgres:password@localhost:5432/test', REDIS_URL: 'redis://localhost:6379', OPENROUTER_API_KEY: 'k', OPENROUTER_EMBEDDING_MODEL: 'e', OPENROUTER_QUESTION_MODEL: 'q' });
}

async function build(content: string, topics: string[], llm: () => unknown) {
  setBackendEnv();
  const { FlashcardGenerationService } = await import('../flashcard/flashcard-generation.service.js');
  const persisted: Array<{ front: string; back: string; topicId: string; status: string }> = [];
  let llmCalls = 0; let lastPrompt = '';
  const service = new FlashcardGenerationService({
    client: { async createStructuredChatCompletion(input: { messages: Array<{ content: string }> }) { llmCalls += 1; lastPrompt = input.messages[0]!.content; return llm(); } } as never,
    repository: {
      async findFlashcardGenerationChunkIds() { return ['chunk-1']; },
      async findChunkForFlashcardGeneration() { return { id: 'chunk-1', content, status: 'READY', block: { type: 'THEORY' }, document: { teacherId: 't', monitorId: 'm', subjectId: 's' }, topicLinks: topics.map((topicId) => ({ topicId })) }; },
      async persistFlashcards(rows: unknown[]) { persisted.push(...(rows as typeof persisted)); return { savedCount: rows.length, duplicateCount: 0 }; },
    },
    models: { primary: 'm', fallback: null },
  });
  return { service, persisted, calls: () => llmCalls, prompt: () => lastPrompt };
}

test('extrai pares Pergunta/Resposta do texto corrido do PDF (5 pares) e ignora o título', () => {
  const pairs = extractQuestionAnswerPairs(QA_TEXT);
  assert.equal(pairs.length, 5);
  assert.deepEqual(pairs[0], { question: 'O que e clorofila?', answer: 'Pigmento verde que absorve luz na fotossintese.' });
  assert.equal(pairs[2]!.answer, 'Quebra da molecula de agua na etapa fotoquimica, liberando O2');
  assert.equal(extractQuestionAnswerPairs(THEORY_TEXT).length, 0);
  assert.equal(extractQuestionAnswerPairs('P: O que e uma celula? R: A unidade basica da vida.').length, 1);
});

test('pergunta/resposta com um tópico vira 5 cartões PENDING_REVIEW sem chamar o LLM', async () => {
  const { service, persisted, calls } = await build(QA_TEXT, ['topic-1'], () => { throw new Error('LLM não deveria ser chamado'); });
  const result = await service.processDocument('doc-1', 1);
  assert.equal(calls(), 0);
  assert.equal(result.status, 'READY'); assert.equal(result.persisted, 5); assert.equal(result.rejected, 0);
  assert.equal(persisted.length, 5);
  assert.ok(persisted.every((card) => card.status === 'PENDING_REVIEW' && card.topicId === 'topic-1'));
  assert.deepEqual(persisted.map((card) => card.front).slice(0, 2), ['O que e clorofila?', 'Onde ocorre a respiracao celular?']);
});

test('citações de página e rótulos de uma letra em minúsculas não são pares (chunk teórico segue para o LLM)', async () => {
  assert.equal(extractQuestionAnswerPairs('Conforme Silva (2010, p. 45), a regra vale. Ver r. 3 do manual.').length, 0);
  assert.equal(extractQuestionAnswerPairs('Veja p. 12 para detalhes. R: não se aplica neste caso.').length, 0);
  assert.equal(extractQuestionAnswerPairs('Resumo. P: um unico rotulo sem pergunta clara R: resposta solta sem interrogacao.').length, 0, 'um único par P/R sem "?" não basta');
  assert.equal(extractQuestionAnswerPairs('P: O que e uma celula? R: A unidade basica da vida.').length, 1, 'um par P/R com "?" vale');
  const theory = 'Conforme Silva (2010, p. 45), a fotossintese converte energia luminosa em energia quimica nas plantas. Ver r. 3 do manual.';
  const { service, persisted, calls } = await build(theory, ['topic-1'], () => ({ eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{ front: 'O que a fotossintese converte?', back: 'Energia luminosa em energia quimica.', evidence: ['a fotossintese converte energia luminosa em energia quimica nas plantas.'], kind: 'DEFINITION', difficulty: null, topicId: 'topic-1' }] }));
  const result = await service.processDocument('doc-1', 1);
  assert.equal(calls(), 1); assert.equal(result.persisted, 1); assert.equal(persisted.length, 1);
});

test('chunk misto: a resposta termina antes da teoria, que segue para o LLM', async () => {
  const mixed = 'Pergunta: O que e mitose? Resposta: Divisao celular. Teoria: A meiose ocorre nas gametas e reduz o numero de cromossomos pela metade em quatro celulas filhas geneticamente distintas.';
  const pairs = extractQuestionAnswerPairs(mixed);
  assert.deepEqual(pairs, [{ question: 'O que e mitose?', answer: 'Divisao celular.' }]);
  const { service, persisted, calls } = await build(mixed, ['topic-1'], () => ({ eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{ front: 'O que ocorre na meiose?', back: 'Reducao do numero de cromossomos pela metade.', evidence: ['A meiose ocorre nas gametas e reduz o numero de cromossomos pela metade'], kind: 'DEFINITION', difficulty: null, topicId: 'topic-1' }] }));
  const result = await service.processDocument('doc-1', 1);
  assert.equal(calls(), 1, 'a teoria foi ao LLM');
  assert.equal(result.persisted, 2);
  assert.deepEqual(persisted.map((card) => card.front).sort(), ['O que e mitose?', 'O que ocorre na meiose?']);
  assert.equal(persisted.find((card) => card.front === 'O que e mitose?')!.back, 'Divisao celular.', 'o verso não engole a teoria');
});

test('rótulos em qualquer caixa e pergunta sem resposta não é fundida com a seguinte', () => {
  assert.equal(extractQuestionAnswerPairs('PERGUNTA: O que e DNA? RESPOSTA: Molecula que guarda a informacao genetica.').length, 1);
  assert.equal(extractQuestionAnswerPairs('pergunta: O que e RNA? resposta: Molecula que transmite a informacao genetica.').length, 1);
  assert.deepEqual(extractQuestionAnswerPairs('Pergunta: O que e A? Pergunta: O que e B? Resposta: Um B.'), [{ question: 'O que e B?', answer: 'Um B.' }]);
  assert.equal(extractQuestionAnswerPairs('J. P. Silva e R. Souza publicaram o estudo sobre a celula.').length, 0);
});

test('pares repetidos no mesmo arquivo não geram cartões duplicados', async () => {
  const doubled = `${QA_TEXT} Pergunta: O que e clorofila? Resposta: Pigmento verde que absorve luz na fotossintese. Pergunta: O que e   clorofila? Resposta: Pigmento verde que absorve luz na fotossintese.`;
  const { service, persisted } = await build(doubled, ['topic-1'], () => { throw new Error('sem LLM'); });
  const result = await service.processDocument('doc-1', 1);
  assert.equal(result.persisted, 5); assert.equal(persisted.length, 5);
});

test('com vários tópicos o prompt instrui o LLM a converter pares P/R e o resultado é persistido', async () => {
  const { service, persisted, calls, prompt } = await build(QA_TEXT, ['topic-a', 'topic-b'], () => ({
    eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{ front: 'O que é clorofila?', back: 'Pigmento verde que absorve luz na fotossintese.', evidence: ['Pigmento verde que absorve luz na fotossintese.'], kind: 'DEFINITION', difficulty: null, topicId: 'topic-a' }],
  }));
  const result = await service.processDocument('doc-1', 1);
  assert.equal(calls(), 1); assert.match(prompt(), /pares explicitos de Pergunta\/Resposta/);
  assert.equal(result.persisted, 1); assert.equal(persisted[0]!.topicId, 'topic-a');
});

test('lista vazia do LLM em texto sem pares → READY com 0 cartões → aviso FLASHCARDS_EMPTY → PARTIAL_SUCCESS com texto amigável', async () => {
  setBackendEnv();
  const { flashcardsEmptyWarning, resolveDocumentStatus } = await import('../document-worker.service.js');
  const { service } = await build(THEORY_TEXT, ['topic-1'], () => ({ eligible: false, reason: 'NO_STUDY_VALUE', flashcards: [] }));
  const empty = await service.processDocument('doc-1', 1);
  assert.equal(empty.persisted, 0);
  const warning = flashcardsEmptyWarning(empty);
  assert.equal(warning, 'FLASHCARDS_EMPTY');
  assert.equal(resolveDocumentStatus([], [warning!]), 'PARTIAL_SUCCESS');
  assert.equal(mapDocumentWarning(`Operacoes pendentes: ; Avisos: ${warning}`), 'Não encontramos conteúdo para gerar flashcards neste arquivo.');

  const full = await (await build(THEORY_TEXT, ['topic-1'], () => ({ eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{ front: 'O que a fotossintese converte?', back: 'Energia luminosa em energia quimica.', evidence: ['A fotossintese converte energia luminosa em energia quimica nas plantas.'], kind: 'DEFINITION', difficulty: 'EASY', topicId: 'topic-1' }] }))).service.processDocument('doc-1', 1);
  assert.equal(flashcardsEmptyWarning(full), null);
  assert.equal(flashcardsEmptyWarning({ status: 'READY', persisted: 0, duplicates: 3 }), null, 'reprocesso só com duplicados não é vazio');
  assert.equal(flashcardsEmptyWarning({ status: 'FAILED', persisted: 0, duplicates: 0 }), null);
  assert.equal(resolveDocumentStatus([], []), 'READY');
});
