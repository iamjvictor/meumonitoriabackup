/**
 * Reentrega do documento (Cloud Tasks pode reexecutar a mesma tarefa): a segunda execução recebe do LLM
 * um texto diferente para a mesma unidade. Com a memoização por unidade, questões e flashcards não duplicam.
 * O controle (memo passthrough = comportamento antigo) reproduz a duplicação.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

const url = process.env.FENCE_TEST_DATABASE_URL;
const skip = !url;

async function seed(kind: 'QUESTION' | 'THEORY') {
  const { prisma } = await import('../../../lib/prisma.js');
  const prefix = `reentry-${randomUUID()}`;
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'QA', email: `${prefix}@local.test`, username: prefix, area: 'Química', pageSlug: prefix, termsAcceptedAt: new Date() }, select: { id: true } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: prefix }, select: { id: true } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: prefix, position: 0 }, select: { id: true } });
  const topic = await prisma.monitorTopic.create({ data: { subjectId: subject.id, name: prefix, position: 0 }, select: { id: true } });
  const content = kind === 'QUESTION'
    ? '01. Qual é o símbolo químico do sódio na tabela periódica? A) S B) Na C) So D) Sd E) N'
    : 'Definição: a eletronegatividade é a tendência de um átomo atrair elétrons em uma ligação química covalente. Ela cresce ao longo do período e diminui ao descer no grupo da tabela periódica.';
  const document = await prisma.monitorDocument.create({ data: { teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, topicId: topic.id, tag: kind === 'QUESTION' ? 'QUESTIONS' : 'KNOWLEDGE_BASE', originalName: `${prefix}.pdf`, storagePath: `${prefix}.pdf`, mimeType: 'application/pdf', sizeBytes: 1, status: 'PROCESSING' }, select: { id: true } });
  const text = await prisma.documentText.create({ data: { documentId: document.id, extractionVersion: 'qa', rawContent: content, normalizedContent: content, pageCount: 1, qualityDetails: {} }, select: { id: true } });
  const hash = createHash('sha256').update(content).digest('hex');
  const block = await prisma.documentBlock.create({ data: { documentId: document.id, documentTextId: text.id, blockIndex: 0, type: kind, rawContent: content, normalizedContent: content, sectionPath: [], questionNumber: kind === 'QUESTION' ? '01' : null, pageStart: 1, pageEnd: 1, charStart: 0, charEnd: content.length, contentHash: hash, detectionMethod: 'MANUAL', status: 'READY' }, select: { id: true } });
  const chunk = await prisma.documentChunk.create({ data: { documentId: document.id, blockId: block.id, teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, chunkIndex: 0, content, contentHash: hash, charCount: content.length, tokenCount: 40, pageStart: 1, pageEnd: 1, pages: [1], status: 'READY' }, select: { id: true } });
  await prisma.documentChunkTopic.create({ data: { chunkId: chunk.id, topicId: topic.id } });
  return { prisma, documentId: document.id, chunkId: chunk.id, topicId: topic.id };
}

test('flashcards: reentrega com resposta diferente do LLM não duplica (memo) e duplica sem memo (controle)', { skip }, async () => {
  const { FlashcardGenerationService } = await import('../flashcard/flashcard-generation.service.js');
  const { findChunkForFlashcardGeneration, findFlashcardGenerationChunkIds } = await import('../../../repositories/document-worker.repository.js');
  const { saveGeneratedFlashcards } = await import('../../../repositories/flashcard.repository.js');
  const { createPrismaGenerationMemo, passthroughGenerationMemo } = await import('../../../repositories/document-generation-snapshot.repository.js');
  const repository = { findChunkForFlashcardGeneration, findFlashcardGenerationChunkIds, persistFlashcards: saveGeneratedFlashcards } as never;
  const run = async (memo: never, topicId: string, documentId: string) => {
    let call = 0;
    const client = { createStructuredChatCompletion: async () => {
      call++;
      return { eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{
        front: call === 1 ? 'O que é eletronegatividade?' : 'Defina eletronegatividade em uma ligação covalente.',
        back: 'A tendência de um átomo atrair elétrons em uma ligação química covalente.',
        evidence: ['a eletronegatividade é a tendência de um átomo atrair elétrons em uma ligação química covalente'],
        kind: 'DEFINITION', difficulty: 'EASY', topicId,
      }] };
    } } as never;
    const service = new FlashcardGenerationService({ client, repository, models: { primary: 'm', fallback: null }, memo });
    await service.processDocument(documentId, 1); // primeira entrega
    await service.processDocument(documentId, 1); // reentrega, LLM devolve outro texto
    return call;
  };
  const a = await seed('THEORY');
  const calls = await run(createPrismaGenerationMemo(a.prisma) as never, a.topicId, a.documentId);
  assert.equal(await a.prisma.flashcard.count({ where: { topicId: a.topicId } }), 1);
  assert.equal(calls, 1, 'a reentrega reutiliza o snapshot sem chamar o LLM');

  const b = await seed('THEORY');
  await run(passthroughGenerationMemo as never, b.topicId, b.documentId);
  assert.equal(await b.prisma.flashcard.count({ where: { topicId: b.topicId } }), 2, 'controle: sem memo a reentrega duplica');
});

test('flashcards: duas entregas simultâneas convergem para o mesmo snapshot (zero duplicatas)', { skip }, async () => {
  const { FlashcardGenerationService } = await import('../flashcard/flashcard-generation.service.js');
  const { findChunkForFlashcardGeneration, findFlashcardGenerationChunkIds } = await import('../../../repositories/document-worker.repository.js');
  const { saveGeneratedFlashcards } = await import('../../../repositories/flashcard.repository.js');
  const { createPrismaGenerationMemo } = await import('../../../repositories/document-generation-snapshot.repository.js');
  const s = await seed('THEORY');
  const make = (front: string, delay: number) => new FlashcardGenerationService({
    client: { createStructuredChatCompletion: async () => { await new Promise((r) => setTimeout(r, delay)); return { eligible: true, reason: 'CONCEPTUAL_CONTENT', flashcards: [{ front, back: 'A tendência de um átomo atrair elétrons em uma ligação química covalente.', evidence: ['a eletronegatividade é a tendência de um átomo atrair elétrons em uma ligação química covalente'], kind: 'DEFINITION', difficulty: 'EASY', topicId: s.topicId }] }; } } as never,
    repository: { findChunkForFlashcardGeneration, findFlashcardGenerationChunkIds, persistFlashcards: saveGeneratedFlashcards } as never,
    models: { primary: 'm', fallback: null }, memo: createPrismaGenerationMemo(s.prisma),
  });
  await Promise.all([make('O que é eletronegatividade?', 30).processDocument(s.documentId, 1), make('Defina eletronegatividade em uma ligação covalente.', 60).processDocument(s.documentId, 1)]);
  assert.equal(await s.prisma.flashcard.count({ where: { topicId: s.topicId } }), 1);
});

test('questões: reentrega com saída diferente do LLM mantém 1 questão com o texto original (memo); sem memo, sobrescreve e cria extra (controle)', { skip }, async () => {
  const { StructuredQuestionExtractionService } = await import('../structured-question-extraction.service.js');
  const { createPrismaGenerationMemo, passthroughGenerationMemo } = await import('../../../repositories/document-generation-snapshot.repository.js');
  const alternatives = [{ label: 'A', text: 'S' }, { label: 'B', text: 'Na' }, { label: 'C', text: 'So' }, { label: 'D', text: 'Sd' }, { label: 'E', text: 'N' }];
  const run = async (memo: unknown, documentId: string, chunkId: string) => {
    let call = 0;
    const q = (number: string, statement: string) => ({ number, statement, alternatives, correctAnswer: null, institution: null, year: null, sourceChunkIds: [chunkId], visualEvidence: [] });
    const client = { createStructuredChatCompletion: async () => {
      call++;
      // 1ª entrega: uma questão. Reentrega: o LLM reescreve o enunciado e "enxerga" uma questão a mais.
      return { questions: call === 1
        ? [q('01', 'Qual é o símbolo químico do sódio na tabela periódica?')]
        : [q('01', 'Qual o símbolo químico do elemento sódio na tabela periódica?'), q('02', 'Qual elemento químico tem o símbolo Na na tabela periódica?')] };
    } } as never;
    const service = new StructuredQuestionExtractionService(client, undefined, undefined, undefined, undefined, false, undefined, memo as never);
    await service.processDocument(documentId);
    await service.processDocument(documentId);
    return call;
  };
  const list = async (prisma: any, documentId: string) => (await prisma.question.findMany({ where: { sources: { some: { documentId } } }, select: { text: true } })).map((r: { text: string }) => r.text).sort();
  const a = await seed('QUESTION');
  assert.equal(await run(createPrismaGenerationMemo(a.prisma), a.documentId, a.chunkId), 1, 'a reentrega reutiliza o snapshot sem chamar o LLM');
  assert.deepEqual(await list(a.prisma, a.documentId), ['Qual é o símbolo químico do sódio na tabela periódica?']);
  const b = await seed('QUESTION');
  await run(passthroughGenerationMemo, b.documentId, b.chunkId);
  const control = await list(b.prisma, b.documentId);
  assert.equal(control.length, 2, `controle: sem memo a reentrega cria questão extra: ${JSON.stringify(control)}`);
  assert.ok(!control.includes('Qual é o símbolo químico do sódio na tabela periódica?'), 'controle: sem memo o enunciado original é sobrescrito');
});

test('questões: duas entregas simultâneas com saídas diferentes convergem para 1 questão', { skip }, async () => {
  const { StructuredQuestionExtractionService } = await import('../structured-question-extraction.service.js');
  const { createPrismaGenerationMemo } = await import('../../../repositories/document-generation-snapshot.repository.js');
  const s = await seed('QUESTION');
  const alternatives = [{ label: 'A', text: 'S' }, { label: 'B', text: 'Na' }, { label: 'C', text: 'So' }, { label: 'D', text: 'Sd' }, { label: 'E', text: 'N' }];
  const make = (statements: string[], delay: number) => new StructuredQuestionExtractionService({ createStructuredChatCompletion: async () => {
    await new Promise((r) => setTimeout(r, delay));
    return { questions: statements.map((statement, i) => ({ number: String(i + 1).padStart(2, '0'), statement, alternatives, correctAnswer: null, institution: null, year: null, sourceChunkIds: [s.chunkId], visualEvidence: [] })) };
  } } as never, undefined, undefined, undefined, undefined, false, undefined, createPrismaGenerationMemo(s.prisma) as never);
  await Promise.all([
    make(['Qual é o símbolo químico do sódio na tabela periódica?'], 30).processDocument(s.documentId),
    make(['Qual o símbolo químico do elemento sódio na tabela periódica?', 'Qual elemento químico tem o símbolo Na na tabela periódica?'], 60).processDocument(s.documentId),
  ]);
  assert.equal(await s.prisma.question.count({ where: { sources: { some: { documentId: s.documentId } } } }), 1);
});

test('snapshot expira após o TTL (reprocessamento gera de novo) e é apagado com o documento', { skip }, async () => {
  const { createPrismaGenerationMemo } = await import('../../../repositories/document-generation-snapshot.repository.js');
  const s = await seed('THEORY');
  const unit = { stage: 'FLASHCARDS' as const, unitKey: s.chunkId, contentHash: 'h', documentId: s.documentId };
  const memo = createPrismaGenerationMemo(s.prisma);
  assert.deepEqual((await memo(unit, async () => 'v1')).value, 'v1');
  assert.deepEqual(await memo(unit, async () => 'v2'), { value: 'v1', reused: true });
  await s.prisma.$executeRaw`UPDATE document_generation_snapshots SET created_at = now() - interval '25 hours' WHERE unit_key = ${s.chunkId}`;
  assert.deepEqual(await memo(unit, async () => 'v3'), { value: 'v3', reused: false });
  assert.deepEqual(await memo(unit, async () => 'v4'), { value: 'v3', reused: true });
  await s.prisma.$executeRaw`DELETE FROM document_chunk_topics WHERE chunk_id = ${s.chunkId}::uuid`;
  await s.prisma.$executeRaw`DELETE FROM document_chunks WHERE document_id = ${s.documentId}::uuid`;
  await s.prisma.$executeRaw`DELETE FROM document_blocks WHERE document_id = ${s.documentId}::uuid`;
  await s.prisma.$executeRaw`DELETE FROM document_texts WHERE document_id = ${s.documentId}::uuid`;
  await s.prisma.$executeRaw`DELETE FROM monitor_documents WHERE id = ${s.documentId}::uuid`;
  const left = await s.prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM document_generation_snapshots WHERE unit_key = ${s.chunkId}`;
  assert.equal(left[0]!.n, 0);
});

test('flashcards gravam document_id no snapshot', { skip }, async () => {
  const s = await seed('THEORY');
  const { FlashcardGenerationService } = await import('../flashcard/flashcard-generation.service.js');
  const { findChunkForFlashcardGeneration, findFlashcardGenerationChunkIds } = await import('../../../repositories/document-worker.repository.js');
  const { saveGeneratedFlashcards } = await import('../../../repositories/flashcard.repository.js');
  const { createPrismaGenerationMemo } = await import('../../../repositories/document-generation-snapshot.repository.js');
  await new FlashcardGenerationService({ client: { createStructuredChatCompletion: async () => ({ eligible: false, reason: 'NO_STUDY_VALUE', flashcards: [] }) } as never,
    repository: { findChunkForFlashcardGeneration, findFlashcardGenerationChunkIds, persistFlashcards: saveGeneratedFlashcards } as never,
    models: { primary: 'm', fallback: null }, memo: createPrismaGenerationMemo(s.prisma) }).processDocument(s.documentId, 1);
  const rows = await s.prisma.$queryRaw<Array<{ document_id: string }>>`SELECT document_id::text FROM document_generation_snapshots WHERE unit_key = ${s.chunkId}`;
  assert.deepEqual(rows.map((r) => r.document_id), [s.documentId]);
});
