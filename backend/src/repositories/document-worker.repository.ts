import { withInjectionScan } from '../worker/services/chunk-injection-scan.js';
import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { acquireDocumentAdvisoryLocks } from './document-advisory-lock.js';
import { prisma } from '../lib/prisma.js';
import { assertActiveEntityFence, fencedWrite } from '../core/tasks/domain-fence.js';

const DOCUMENT_TEXT_TRANSACTION_TIMEOUT_MS = 15_000;

export type DoclingChunkInput = {
  index: number;
  text: string;
  rawText: string;
  headings: string[];
  pages: number[];
  type: 'text' | 'table' | 'formula' | 'mixed';
  tokens: number;
  provenance: Array<Record<string, unknown>>;
  formulaEvidence?: Array<{ pageNumber: number; itemRef: string; bbox: number[] | null; originalText: string | null; enrichedText: string }>;
  inlineFormulaEvidence?: Array<{ pageNumber: number; itemRef: string; bbox: number[] | null; baseText: string; raisedText: string; normalizedText: string; sourceText: string; evidenceSource: 'PDF_CHARACTER_GEOMETRY'; heightRatio: number; raiseRatio: number }>;
};

export type SaveDoclingChunksInput = {
  expectedHash: string;
  engine: string;
  tokenizerId: string;
  chunkerVersion: string;
  pageCount: number;
  chunks: DoclingChunkInput[];
};

export function validateDoclingChunkBatch(input: SaveDoclingChunksInput) {
  if (!/^[a-f0-9]{64}$/i.test(input.expectedHash)) throw new Error('Hash do documento inválido.');
  if (!Number.isInteger(input.pageCount) || input.pageCount < 0) throw new Error('Contagem de páginas inválida.');
  if (!input.engine || !input.tokenizerId || !input.chunkerVersion) throw new Error('Proveniência do chunk incompleta.');
  if (input.chunks.length === 0) throw new Error('Lote de chunks Docling vazio.');
  input.chunks.forEach((chunk, index) => {
    if (chunk.index !== index) throw new Error('Índice dos chunks precisa ser contíguo.');
    if (!chunk.text.trim() || !chunk.rawText.trim()) throw new Error('Texto de chunk vazio.');
    if (!Number.isInteger(chunk.tokens) || chunk.tokens < 1 || chunk.tokens > 500) throw new Error('Contagem de tokens inválida ou acima do limite.');
    if (new Set(chunk.pages).size !== chunk.pages.length || chunk.pages.some((page) => !Number.isInteger(page) || page < 1 || page > input.pageCount)) {
      throw new Error('Páginas do chunk inválidas.');
    }
    if (!['text', 'table', 'formula', 'mixed'].includes(chunk.type)) throw new Error('Tipo de chunk inválido.');
  });
}

export function mergeFormulaEvidenceIntoProvenance(
  provenance: Array<Record<string, unknown>>,
  formulaEvidence: DoclingChunkInput['formulaEvidence'],
  inlineFormulaEvidence: DoclingChunkInput['inlineFormulaEvidence'] = undefined,
) {
  const merged = provenance.map((entry) => ({ ...entry }));
  for (const evidence of formulaEvidence ?? []) {
    const matching = merged.find((entry) => entry.page === evidence.pageNumber && entry.item_ref === evidence.itemRef);
    const value = { originalText: evidence.originalText, enrichedText: evidence.enrichedText };
    if (matching) matching.formulaEvidence = value;
    else merged.push({ page: evidence.pageNumber, item_ref: evidence.itemRef, bbox: evidence.bbox, formulaEvidence: value });
  }
  for (const evidence of inlineFormulaEvidence ?? []) {
    const matching = merged.find((entry) => entry.page === evidence.pageNumber && entry.item_ref === evidence.itemRef);
    if (matching) matching.inlineFormulaEvidence = { ...evidence };
    else merged.push({ page: evidence.pageNumber, item_ref: evidence.itemRef, bbox: evidence.bbox, inlineFormulaEvidence: { ...evidence } });
  }
  return merged;
}

export async function findReusableDoclingChunks(documentId: string, expectedHash: string, chunkerVersion: string) {
  const chunks = await prisma.documentChunk.findMany({
    where: { documentId, docHash: expectedHash, engine: 'docling', chunkerVersion, sourceKey: { not: null } },
    orderBy: { chunkIndex: 'asc' },
    select: { id: true, chunkIndex: true, sourceKey: true, status: true, content: true, pages: true, provenance: true },
  });
  const complete = chunks.length > 0 && chunks.every((chunk, index) => chunk.chunkIndex === index && Boolean(chunk.sourceKey));
  return { reusable: complete, chunkCount: complete ? chunks.length : 0, chunks: complete ? chunks : [] };
}

export async function saveDoclingChunks(documentId: string, input: SaveDoclingChunksInput): Promise<{ savedCount: number; reused: boolean; chunkIds: string[] }> {
  validateDoclingChunkBatch(input);
  const document = await prisma.monitorDocument.findUnique({
    where: { id: documentId },
    select: { id: true, teacherId: true, monitorId: true, subjectId: true, topicLinks: { select: { topicId: true } } },
  });
  if (!document) throw new Error('Documento nao encontrado para salvar chunks Docling.');

  const rows = input.chunks.map((chunk) => {
    const sourceKey = [documentId, input.expectedHash, input.engine, input.chunkerVersion, chunk.index].join(':');
    return {
      id: randomUUID(), documentId: document.id, teacherId: document.teacherId,
      monitorId: document.monitorId, subjectId: document.subjectId, blockId: null,
      chunkIndex: chunk.index, content: chunk.rawText, embeddingContent: chunk.text,
      contentHash: createHash('sha256').update(chunk.rawText).digest('hex'),
      charCount: chunk.rawText.length, tokenCount: chunk.tokens,
      pageStart: chunk.pages.length ? Math.min(...chunk.pages) : null,
      pageEnd: chunk.pages.length ? Math.max(...chunk.pages) : null,
      pages: chunk.pages as Prisma.InputJsonValue, headings: chunk.headings as Prisma.InputJsonValue,
      chunkType: chunk.type, engine: input.engine, tokenizerId: input.tokenizerId,
      chunkerVersion: input.chunkerVersion,
      provenance: mergeFormulaEvidenceIntoProvenance(chunk.provenance, chunk.formulaEvidence, chunk.inlineFormulaEvidence) as Prisma.InputJsonValue,
      docHash: input.expectedHash, sourceKey, status: 'EMBEDDING_PENDING' as const,
    };
  });

  return prisma.$transaction(async (transaction) => {
    await assertActiveEntityFence(transaction, 'monitor_documents', documentId);
    await acquireDocumentAdvisoryLocks(transaction, [documentId]);
    const existing = await transaction.documentChunk.findMany({
      where: { documentId },
      select: {
        id: true, sourceKey: true, chunkIndex: true, contentHash: true, content: true,
        embeddingContent: true, pageStart: true, pageEnd: true, chunkType: true, provenance: true,
        flashcardSources: { select: { flashcardId: true }, take: 1 },
        questionSources: { select: { questionId: true }, take: 1 },
        questionSpanLinks: { select: { questionSpanId: true }, take: 1 },
        visualAssets: { select: { visualAssetId: true }, take: 1 },
      },
    });
    const inputKeys = rows.map((row) => row.sourceKey).sort();
    const existingKeys = existing.map((row) => row.sourceKey).filter((key): key is string => Boolean(key)).sort();
    const existingBySourceKey = new Map(existing.map((row) => [row.sourceKey, row]));
    const sameChunkContent = rows.every((row) => {
      const current = existingBySourceKey.get(row.sourceKey);
      return current
        && current.contentHash === row.contentHash
        && current.content === row.content
        && current.embeddingContent === row.embeddingContent
        && JSON.stringify(current.provenance) === JSON.stringify(row.provenance)
        && current.pageStart === row.pageStart
        && current.pageEnd === row.pageEnd;
    });
    if (existing.length === rows.length && sameChunkContent && inputKeys.every((key, index) => key === existingKeys[index])) {
      return { savedCount: existing.length, reused: true, chunkIds: existing.sort((a, b) => a.chunkIndex - b.chunkIndex).map((row) => row.id) };
    }
    if (existing.some((row) => row.flashcardSources.length || row.questionSources.length || row.questionSpanLinks.length || row.visualAssets.length)) {
      throw new Error('Substituicao de chunks abortada: ha fontes de flashcards, questoes, spans ou assets visuais vinculados; chunks foram preservados.');
    }
    await transaction.documentChunk.deleteMany({ where: { documentId } });
    if (rows.length) {
      await transaction.documentChunk.createMany({ data: withInjectionScan(documentId, rows) });
      const topicIds = Array.from(new Set(document.topicLinks.map((topic) => topic.topicId).filter((id): id is string => Boolean(id))));
      const topicRows = rows.flatMap((row) => topicIds.map((topicId) => ({ chunkId: row.id, topicId })));
      if (topicRows.length) await transaction.documentChunkTopic.createMany({ data: topicRows, skipDuplicates: true });
    }
    return { savedCount: rows.length, reused: false, chunkIds: rows.map((row) => row.id) };
  }, { maxWait: 10_000, timeout: DOCUMENT_TEXT_TRANSACTION_TIMEOUT_MS });
}

export function assertChunkReplacementSafe(
  hasExistingFlashcardSource: boolean,
  hasExistingQuestionSource = false,
  hasExistingQuestionSpan = false,
  hasExistingVisualAsset = false,
) {
  if (hasExistingFlashcardSource || hasExistingQuestionSource || hasExistingQuestionSpan || hasExistingVisualAsset) {
    throw new Error('Substituicao de chunks abortada: ha FlashcardSource, QuestionSource de questoes, spans ou assets visuais vinculados; chunks e evidencias foram preservados.');
  }
}

export async function findDocumentForProcessing(documentId: string) {
  console.log('Buscando documento no banco para o worker', {
    event: 'monitor.document_repository_lookup_started',
    documentId,
  });

  const document = await prisma.monitorDocument.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      storagePath: true,
      originalName: true,
      mimeType: true,
      sizeBytes: true,
      tag: true,
      monitorId: true,
      subjectId: true,
      topicId: true,
      topicLinks: { select: { topicId: true } },
      // Livro grande: o worker processa o original por referência, nunca a cópia de leitura em storagePath.
      originalObject: { select: { provider: true, bucket: true, objectKey: true, generation: true, sizeBytes: true, sha256: true } },
    },
  });

  console.log('Busca do documento concluida', {
    event: 'monitor.document_repository_lookup_completed',
    documentId,
    found: Boolean(document),
    topicLinkCount: document?.topicLinks.length || 0,
  });

  return document;
}

export async function saveDocumentTextExtraction(input: {
  documentId: string;
  extractionVersion: string;
  rawContent: string;
  normalizedContent?: string | null;
  pageCount?: number | null;
  quality: 'GOOD' | 'PARTIAL' | 'NEEDS_OCR' | 'FAILED';
  qualityDetails: Prisma.InputJsonValue;
  pages: Array<{
    pageNumber: number;
    rawContent: string;
    normalizedContent?: string | null;
    hasImages?: boolean | null;
    charStart?: number | null;
    charEnd?: number | null;
  }>;
}) {
  console.log('Salvando versao da extracao de texto', {
    event: 'monitor.document_text_persistence_started',
    documentId: input.documentId,
    extractionVersion: input.extractionVersion,
    pageCount: input.pageCount,
    quality: input.quality,
    textChars: input.rawContent.length,
    transactionTimeoutMs: DOCUMENT_TEXT_TRANSACTION_TIMEOUT_MS,
  });

  const extraction = await prisma.$transaction(async (transaction) => {
    await assertActiveEntityFence(transaction, 'monitor_documents', input.documentId);
    const existing = await transaction.documentText.findUnique({
      where: { documentId_extractionVersion: { documentId: input.documentId, extractionVersion: input.extractionVersion } },
      select: { id: true, documentId: true, extractionVersion: true, pageCount: true, quality: true, rawContent: true },
    });
    if (existing && existing.rawContent !== input.rawContent) {
      const [questionSource, questionSpan, flashcardSource] = await Promise.all([
        transaction.questionSource.findFirst({ where: { documentId: input.documentId }, select: { id: true } }),
        transaction.questionSpan.findFirst({ where: { documentId: input.documentId }, select: { id: true } }),
        transaction.flashcardSource.findFirst({ where: { chunk: { documentId: input.documentId } }, select: { chunkId: true } }),
      ]);
      if (questionSource || questionSpan || flashcardSource) {
        throw new Error('Reextracao abortada: o texto do documento mudou e ha questoes ou flashcards vinculados; a versao anterior foi preservada.');
      }
    }

    const extractionData = {
      rawContent: input.rawContent,
      normalizedContent: input.normalizedContent ?? null,
      pageCount: input.pageCount ?? null,
      quality: input.quality,
      qualityDetails: input.qualityDetails,
    };
    const extraction = existing
      ? await transaction.documentText.update({ where: { id: existing.id }, data: extractionData, select: {
        id: true, documentId: true, extractionVersion: true, pageCount: true, quality: true,
      } })
      : await transaction.documentText.create({ data: {
        documentId: input.documentId,
        extractionVersion: input.extractionVersion,
        ...extractionData,
      }, select: {
        id: true, documentId: true, extractionVersion: true, pageCount: true, quality: true,
      } });

    await transaction.documentPage.deleteMany({ where: { documentTextId: extraction.id } });
    if (input.pages.length) {
      await transaction.documentPage.createMany({
        data: input.pages.map((page) => ({ ...page, documentTextId: extraction.id })),
      });
    }
    return extraction;
  }, {
    maxWait: 10_000,
    timeout: DOCUMENT_TEXT_TRANSACTION_TIMEOUT_MS,
  });

  console.log('Versao da extracao de texto salva', {
    event: 'monitor.document_text_persistence_completed',
    documentId: input.documentId,
    documentTextId: extraction.id,
    extractionVersion: extraction.extractionVersion,
    pageCount: extraction.pageCount,
    quality: extraction.quality,
  });

  return extraction;
}

export type DocumentChunkInput = {
  blockId: string;
  chunkIndexInBlock: number;
  content: string;
  embeddingContent: string | null;
  tokenCount: number;
  charStart: number;
  charEnd: number;
  pageStart: number | null;
  pageEnd: number | null;
  status: 'EMBEDDING_PENDING' | 'READY';
};

export async function findDocumentBlocksForChunking(documentId: string, documentTextId: string) {
  console.log('Buscando blocos estruturais para chunking', {
    event: 'monitor.document_blocks_for_chunking_lookup_started',
    documentId,
    documentTextId,
  });

  const document = await prisma.monitorDocument.findUnique({
    where: { id: documentId },
    select: {
      originalName: true,
      subject: { select: { name: true } },
      topicLinks: { select: { topic: { select: { name: true } } } },
    },
  });

  const blocks = await prisma.documentBlock.findMany({
    where: { documentId, documentTextId, status: { not: 'FAILED' } },
    select: {
      id: true,
      blockIndex: true,
      type: true,
      title: true,
      normalizedContent: true,
      isComplete: true,
      incompleteReason: true,
      sectionPath: true,
      questionNumber: true,
      institution: true,
      examYear: true,
      pageStart: true,
      pageEnd: true,
      topicLinks: {
        where: { status: 'CLASSIFIED', topicId: { not: null } },
        select: {
          topic: { select: { id: true, name: true } },
          confidence: true,
          isPrimary: true,
        },
      },
    },
    orderBy: { blockIndex: 'asc' },
  });

  console.log('Blocos estruturais carregados para chunking', {
    event: 'monitor.document_blocks_for_chunking_lookup_completed',
    documentId,
    documentTextId,
    blockCount: blocks.length,
    blockTypes: blocks.reduce<Record<string, number>>((counts, block) => {
      counts[block.type] = (counts[block.type] || 0) + 1;
      return counts;
    }, {}),
  });

  return {
    blocks,
    context: {
      documentTitle: document?.originalName ?? null,
      subjectName: document?.subject.name ?? null,
      topicNames: document?.topicLinks.map((link) => link.topic.name) ?? [],
    },
  };
}

export async function saveExtractedChunks(documentId: string, chunks: DocumentChunkInput[]) {
  console.log('Preparando chunks para persistencia', {
    event: 'monitor.document_chunks_prepare_started',
    documentId,
    chunkCount: chunks.length,
  });

  const document = await prisma.monitorDocument.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      teacherId: true,
      monitorId: true,
      subjectId: true,
      topicLinks: { select: { topicId: true } },
    },
  });

  if (!document) throw new Error('Documento nao encontrado para salvar chunks.');

  const blockIds = Array.from(new Set(chunks.map((chunk) => chunk.blockId)));
  const blocks = await prisma.documentBlock.findMany({
    where: { id: { in: blockIds }, documentId },
    select: {
      id: true,
      topicLinks: {
        where: { status: 'CLASSIFIED', topicId: { not: null } },
        select: { topicId: true },
      },
    },
  });
  if (blocks.length !== blockIds.length) {
    throw new Error('Um ou mais blocos dos chunks nao pertencem ao documento.');
  }

  const documentTopicIds = Array.from(new Set(
    document.topicLinks
      .map((topic) => topic.topicId)
      .filter((topicId): topicId is string => topicId !== null),
  ));

  const chunkRows = chunks.map((chunk, chunkIndex) => ({
    id: randomUUID(),
    documentId: document.id,
    teacherId: document.teacherId,
    monitorId: document.monitorId,
    subjectId: document.subjectId,
    chunkIndex,
    blockId: chunk.blockId,
    chunkIndexInBlock: chunk.chunkIndexInBlock,
    content: chunk.content,
    embeddingContent: chunk.embeddingContent,
    contentHash: createHash('sha256').update(chunk.content).digest('hex'),
    charCount: chunk.content.length,
    tokenCount: chunk.tokenCount,
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
    pageStart: chunk.pageStart,
    pageEnd: chunk.pageEnd,
    status: chunk.status,
  }));
  const topicIdsByBlockId = new Map(
    blocks.map((block) => {
      const blockTopicIds = Array.from(new Set(
        block.topicLinks
          .map((topic) => topic.topicId)
          .filter((topicId): topicId is string => topicId !== null),
      ));
      return [block.id, blockTopicIds.length > 0 ? blockTopicIds : documentTopicIds] as const;
    }),
  );
  const chunkTopicRows = chunkRows.flatMap((chunk) =>
    (topicIdsByBlockId.get(chunk.blockId) ?? []).map((topicId) => ({
      chunkId: chunk.id,
      topicId,
    })),
  );
  const topicCount = new Set(chunkTopicRows.map((topic) => topic.topicId)).size;
  const topicLinkCount = chunkTopicRows.length;

  console.log('Iniciando transacao dos chunks', {
    event: 'monitor.document_chunks_transaction_started',
      documentId,
      replacingExistingChunks: true,
      chunkCount: chunkRows.length,
      blockCount: blockIds.length,
  });

  await prisma.$transaction(async (transaction) => {
    await assertActiveEntityFence(transaction, 'monitor_documents', documentId);
    // Serialize replacement per document, then re-check the source immediately
    // before the destructive operation. The check outside this transaction is
    // intentionally not trusted for concurrency safety.
    await acquireDocumentAdvisoryLocks(transaction, [documentId]);
    const existingSource = await transaction.flashcardSource.findFirst({
      where: { chunk: { documentId } },
      select: { chunkId: true },
    });
    const existingQuestionSource = await transaction.questionSource.findFirst({
      where: { chunk: { documentId } },
      select: { id: true },
    });
    const existingQuestionSpan = await transaction.questionSpanChunk.findFirst({
      where: { chunk: { documentId } },
      select: { questionSpanId: true },
    });
    const existingVisualAsset = await transaction.documentChunkVisualAsset.findFirst({
      where: { chunk: { documentId } },
      select: { visualAssetId: true },
    });
    const existingChunks = await transaction.documentChunk.findMany({
      where: { documentId },
      orderBy: { chunkIndex: 'asc' },
      select: {
        id: true, blockId: true, chunkIndex: true, chunkIndexInBlock: true, content: true,
        embeddingContent: true, contentHash: true, charStart: true, charEnd: true,
        pageStart: true, pageEnd: true,
      },
    });
    const unchanged = existingChunks.length === chunkRows.length && chunkRows.every((row, index) => {
      const current = existingChunks[index];
      return current
        && current.blockId === row.blockId
        && current.chunkIndex === row.chunkIndex
        && current.chunkIndexInBlock === row.chunkIndexInBlock
        && current.content === row.content
        && current.embeddingContent === row.embeddingContent
        && current.contentHash === row.contentHash
        && current.charStart === row.charStart
        && current.charEnd === row.charEnd
        && current.pageStart === row.pageStart
        && current.pageEnd === row.pageEnd;
    });
    if (unchanged) return;
    assertChunkReplacementSafe(
      Boolean(existingSource),
      Boolean(existingQuestionSource),
      Boolean(existingQuestionSpan),
      Boolean(existingVisualAsset),
    );
    await transaction.documentChunk.deleteMany({ where: { documentId } });

    if (chunkRows.length > 0) {
      await transaction.documentChunk.createMany({ data: withInjectionScan(documentId, chunkRows) });
      await transaction.documentChunkTopic.createMany({
        data: chunkTopicRows,
        skipDuplicates: true,
      });
    }
  });

  console.log('Transacao dos chunks concluida', {
    event: 'monitor.document_chunks_transaction_completed',
    documentId,
    chunkCount: chunkRows.length,
    blockCount: blockIds.length,
    topicLinkCount,
    status: 'EMBEDDING_PENDING',
  });

  return {
    chunkCount: chunkRows.length,
    topicCount,
    topicLinkCount,
  };
}

export async function markDocumentProcessing(documentId: string) {
  console.log('Atualizando documento para PROCESSING', {
    event: 'monitor.document_status_update_started',
    documentId,
    status: 'PROCESSING',
  });

  await fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.monitorDocument.update({
    where: { id: documentId },
    data: { status: 'PROCESSING', errorMessage: null },
  }));

  console.log('Documento atualizado para PROCESSING', {
    event: 'monitor.document_status_update_completed',
    documentId,
    status: 'PROCESSING',
  });
}

export async function markDocumentNeedsOcr(documentId: string) {
  console.log('Atualizando documento para NEEDS_OCR', {
    event: 'monitor.document_status_update_started',
    documentId,
    status: 'NEEDS_OCR',
  });

  await fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.monitorDocument.update({
    where: { id: documentId },
    data: { status: 'NEEDS_OCR', errorMessage: null },
  }));

  console.log('Documento atualizado para NEEDS_OCR', {
    event: 'monitor.document_status_update_completed',
    documentId,
    status: 'NEEDS_OCR',
  });
}

export async function markDocumentReady(documentId: string) {
  console.log('Atualizando documento para READY', {
    event: 'monitor.document_status_update_started',
    documentId,
    status: 'READY',
  });

  await fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.monitorDocument.update({
    where: { id: documentId },
    data: { status: 'READY', errorMessage: null },
  }));

  console.log('Documento atualizado para READY', {
    event: 'monitor.document_status_update_completed',
    documentId,
    status: 'READY',
  });
}

export async function markDocumentPartialSuccess(documentId: string, errorMessage: string) {
  console.log('Atualizando documento para PARTIAL_SUCCESS', {
    event: 'monitor.document_status_update_started',
    documentId,
    status: 'PARTIAL_SUCCESS',
    errorMessage: errorMessage.slice(0, 300),
  });

  await fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.monitorDocument.update({
    where: { id: documentId },
    data: { status: 'PARTIAL_SUCCESS', errorMessage: errorMessage.slice(0, 1000) },
  }));

  console.log('Documento atualizado para PARTIAL_SUCCESS', {
    event: 'monitor.document_status_update_completed',
    documentId,
    status: 'PARTIAL_SUCCESS',
  });
}

export async function markDocumentFailed(documentId: string, errorMessage: string) {
  console.log('Atualizando documento para FAILED', {
    event: 'monitor.document_status_update_started',
    documentId,
    status: 'FAILED',
    errorMessage: errorMessage.slice(0, 300),
  });

  await fencedWrite(prisma, 'monitor_documents', documentId, (db) => db.monitorDocument.update({
    where: { id: documentId },
    data: { status: 'FAILED', errorMessage: errorMessage.slice(0, 1000) },
  }));

  console.log('Documento atualizado para FAILED', {
    event: 'monitor.document_status_update_completed',
    documentId,
    status: 'FAILED',
  });
}

export async function findPendingChunksForEmbedding(documentId: string) {
  console.log('Buscando chunks pendentes de embedding', {
    event: 'monitor.embedding_chunks_lookup_started',
    documentId,
    status: 'EMBEDDING_PENDING',
  });

  const chunks = await prisma.documentChunk.findMany({
    where: { documentId, status: 'EMBEDDING_PENDING' },
    select: {
      id: true,
      chunkIndex: true,
      content: true,
      embeddingContent: true,
      blockId: true,
      tokenCount: true,
    },
    orderBy: { chunkIndex: 'asc' },
  });

  console.log('Chunks pendentes encontrados', {
    event: 'monitor.embedding_chunks_lookup_completed',
    documentId,
    chunkCount: chunks.length,
    chunkIndexes: chunks.map((chunk) => chunk.chunkIndex),
  });

  return chunks;
}

export async function findChunkForFlashcardGeneration(chunkId: string) {
  return prisma.documentChunk.findUnique({
    where: { id: chunkId },
    select: {
      id: true,
      documentId: true,
      content: true,
      status: true,
      block: { select: { type: true } },
      document: {
        select: {
          teacherId: true,
          monitorId: true,
          subjectId: true,
        },
      },
      topicLinks: { select: { topicId: true } },
    },
  });
}

export async function findFlashcardGenerationChunkIds(documentId: string) {
  const chunks = await prisma.documentChunk.findMany({
    where: { documentId, status: 'READY', block: { type: { in: ['THEORY', 'DEFINITION', 'FORMULA', 'EXAMPLE'] } } },
    select: { id: true }, orderBy: { chunkIndex: 'asc' },
  });
  return chunks.map((chunk) => chunk.id);
}

export async function markChunksEmbeddingProcessing(chunkIds: string[]) {
  if (chunkIds.length === 0) return;

  console.log('Atualizando chunks para EMBEDDING_PROCESSING', {
    event: 'monitor.embedding_chunks_status_started',
    chunkCount: chunkIds.length,
  });

  await prisma.documentChunk.updateMany({
    where: { id: { in: chunkIds } },
    data: { status: 'EMBEDDING_PROCESSING' },
  });

  console.log('Chunks atualizados para EMBEDDING_PROCESSING', {
    event: 'monitor.embedding_chunks_status_completed',
    chunkCount: chunkIds.length,
    status: 'EMBEDDING_PROCESSING',
  });
}

export async function saveChunkEmbeddings(
  rows: Array<{
    id: string;
    embedding: number[];
    embeddingModel: string;
    embeddingVersion: string;
  }>,
) {
  const transactionTimeoutMs = 60_000;

  console.log('Persistindo vetores dos chunks', {
    event: 'monitor.embedding_vectors_persist_started',
    chunkCount: rows.length,
    dimensions: rows[0]?.embedding.length || 0,
    transactionTimeoutMs,
  });

  await prisma.$transaction(
    rows.map(({ id, embedding, embeddingModel, embeddingVersion }) => prisma.$executeRaw`
      UPDATE document_chunks
      SET embedding = ${JSON.stringify(embedding)}::extensions.vector,
          embedding_model = ${embeddingModel},
          embedding_version = ${embeddingVersion},
          embedded_at = NOW(),
          status = 'READY'::"ChunkStatus",
          updated_at = NOW()
      WHERE id = ${id}::uuid
    `),
    {
      maxWait: 10_000,
      timeout: transactionTimeoutMs,
    },
  );

  console.log('Vetores dos chunks persistidos', {
    event: 'monitor.embedding_vectors_persist_completed',
    chunkCount: rows.length,
    status: 'READY',
  });
}

export async function markChunksEmbeddingFailed(chunkIds: string[]) {
  if (chunkIds.length === 0) return;

  console.log('Atualizando chunks para FAILED', {
    event: 'monitor.embedding_chunks_failure_started',
    chunkCount: chunkIds.length,
  });

  await prisma.documentChunk.updateMany({
    where: { id: { in: chunkIds } },
    data: { status: 'FAILED' },
  });

  console.log('Chunks atualizados para FAILED', {
    event: 'monitor.embedding_chunks_failure_completed',
    chunkCount: chunkIds.length,
    status: 'FAILED',
  });
}

export async function markChunksEmbeddingPending(chunkIds: string[]) {
  if (chunkIds.length === 0) return;

  await prisma.documentChunk.updateMany({
    where: { id: { in: chunkIds } },
    data: { status: 'EMBEDDING_PENDING' },
  });
}

export async function findQuestionAnalysisScope(documentId: string) {
  return prisma.monitorDocument.findUnique({
    where: { id: documentId },
    select: { id: true, monitorId: true, subjectId: true },
  });
}

export async function findSimilarChunksForQuestionAnalysis(
  scope: { monitorId: string; subjectId: string },
  queryEmbedding: number[],
  limit = 16,
) {
  return prisma.$queryRaw<Array<{
    id: string;
    documentId: string;
    chunkIndex: number;
    content: string;
    similarity: number;
  }>>`
    SELECT
      dc.id,
      dc.document_id AS "documentId",
      dc.chunk_index AS "chunkIndex",
      dc.content,
      1 - (
        dc.embedding::extensions.halfvec(2048)
        <=> ${JSON.stringify(queryEmbedding)}::extensions.halfvec(2048)
      ) AS similarity
    FROM document_chunks dc
    WHERE dc.monitor_id = ${scope.monitorId}::uuid
      AND dc.subject_id = ${scope.subjectId}::uuid
      AND dc.status = 'READY'::"ChunkStatus"
      AND dc.embedding IS NOT NULL
    ORDER BY dc.embedding::extensions.halfvec(2048)
      <=> ${JSON.stringify(queryEmbedding)}::extensions.halfvec(2048)
    LIMIT ${limit}
  `;
}
