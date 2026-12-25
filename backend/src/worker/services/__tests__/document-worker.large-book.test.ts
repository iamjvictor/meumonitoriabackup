import assert from 'node:assert/strict';
import test from 'node:test';

process.env.KNOWLEDGE_BATCH_PROCESSING_ENABLED = 'true';
process.env.KNOWLEDGE_BATCH_SIZE = '20';
process.env.DOCUMENT_INGESTION_V3_ENABLED = 'false';

const documentId = 'b66c921e-20c9-4fc1-81da-a24b7f5e98fa';
const sha = 'c'.repeat(64);
const original = {
  provider: 'gcs', bucket: 'mm-originals-test', objectKey: `originals/t/${documentId}/u.pdf`,
  generation: 1734870000000001n, sizeBytes: 119_025_823n, sha256: sha,
};

test('livro grande: original por referência, fatias com continuação idempotente e recusas claras', async (t) => {
  const events: string[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];
  let manifests: unknown[] = [];
  let current: Record<string, unknown> = {};

  await t.mock.module('../../../lib/prisma.js', {
    namedExports: { prisma: {
      monitorDocument: { async findFirst() { return { teacherId: 'teacher-1' }; } },
      knowledgeDocumentGeneration: { async findUnique() { return { id: 'g-1', status: 'ACTIVE' }; } },
      documentChunk: { async count() { return 900; } },
      documentVisualAsset: { async count() { return 0; } },
      knowledgeProcessingBatch: { async findMany() { return manifests.map((manifest) => ({ manifest })); } },
    } },
  });
  await t.mock.module('../../../repositories/document-worker.repository.js', {
    namedExports: {
      async findDocumentForProcessing() { return current; },
      async markDocumentProcessing() { events.push('processing'); },
      async markDocumentReady() { events.push('ready'); },
      async markDocumentFailed(_id: string, message: string) { events.push('failed'); failures.push(message); },
      async markDocumentPartialSuccess(_id: string, message: string) { events.push('partial'); warnings.push(message); },
      async markDocumentNeedsOcr() {},
      async saveDoclingChunks() { throw new Error('caminho legado não deve rodar'); },
      async findReusableDoclingChunks() { throw new Error('caminho legado não deve rodar'); },
      async findChunkForFlashcardGeneration() { return null; },
      async findFlashcardGenerationChunkIds() { return []; },
    },
  });
  await t.mock.module('../../../repositories/document-processing-job.repository.js', {
    namedExports: {
      DOCUMENT_PROCESSING_VERSION: 4,
      async ensureDocumentProcessingJobs() {},
      async updateDocumentProcessingStage() {},
      async startDocumentProcessingJob() {},
      async completeDocumentProcessingJob() {},
      async failDocumentProcessingJob() {},
      async skipDocumentProcessingJob() {},
    },
  });
  await t.mock.module('../../../lib/supabase.js', {
    namedExports: { supabaseAdmin: { storage: { from() { return { async download() { events.push('download-storagePath'); return { data: new Blob(['x']), error: null }; } }; } } } },
  });
  await t.mock.module('../processing-time-report.service.js', {
    namedExports: { async appendProcessingTimeReport() {}, async appendProcessingStageReport() {}, formatDuration() { return '0s'; } },
  });
  await t.mock.module('../chunk.service.js', { namedExports: { ChunkService: class {} } });
  await t.mock.module('../document-text-extraction.service.js', { namedExports: { DocumentTextExtractionService: class {} } });
  await t.mock.module('../document-block-detection.service.js', { namedExports: { DocumentBlockDetectionService: class {} } });
  await t.mock.module('../embedding.service.js', { namedExports: { EmbeddingService: class {}, logDocumentChunkContent() {} } });
  await t.mock.module('../question-extraction.service.js', { namedExports: { QuestionExtractionService: class {} } });
  await t.mock.module('../topic-profile-generation.service.js', { namedExports: { TopicProfileGenerationService: class {} } });
  await t.mock.module('../knowledge-batch-processing.service.js', { namedExports: { createKnowledgeBatchProcessingService() { throw new Error('o serviço injetado deve ser usado'); } } });
  await t.mock.module('../knowledge-generation-materializer.service.js', { namedExports: { KnowledgeGenerationMaterializerService: class {} } });

  const { DocumentWorkerService, LARGE_BOOK_NOT_KNOWLEDGE_BASE_MESSAGE, largeBookContinuationKey } = await import('../document-worker.service.js');
  const { mapDocumentWarning, pagesWithoutTextWarning } = await import('../../../modules/documents/document-error-message.js');
  const { PermanentTaskError } = await import('../../../core/tasks/task-queue.js');
  const { isPermanentDocumentError } = await import('../../../core/tasks/permanent-errors.js');
  const { professorFailureMessage } = await import('../../../core/tasks/handlers/handlers.js');

  const inspections: Array<Record<string, unknown>> = [];
  const processInputs: Array<Record<string, unknown>> = [];
  const continuations: Array<{ generation: string; delaySeconds: number }> = [];
  let nextResult: Record<string, unknown> = {};
  let materialized = 0;
  let noCapacity: string | false = false;
  const pages = Array.from({ length: 360 }, (_, i) => ({ pageNumber: i + 1, widthPoints: 595, heightPoints: 842, nativeCharacterCount: i % 2 ? 1500 : 0 }));
  const worker = new DocumentWorkerService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {
    originalRefEnabled: true,
    knowledgeBatchProcessingEnabled: true,
    countPdfPages: async () => { throw new Error('não deve contar páginas baixando o PDF'); },
    knowledgeInspector: { async inspect(input: Record<string, unknown>) { inspections.push(input); if (noCapacity) throw Object.assign(new Error('sem vaga'), { code: noCapacity }); return { contentHash: sha, sizeBytes: 119_025_823, pageCount: 360, pages }; } },
    knowledgeBatchProcessingService: { async process(input: Record<string, unknown>) { processInputs.push(input); return nextResult; } },
    knowledgeGenerationMaterializer: { async materializeAndPublish() { materialized += 1; return { generationId: 'g-1', status: 'COMPLETED', pageCount: 360, chunkCount: 900, assetCount: 0, coveredPages: 360 }; } },
    enqueueContinuation: async (_id: string, generation: string, delaySeconds: number) => { continuations.push({ generation, delaySeconds }); },
  } as never);

  const kbDocument = {
    id: documentId, storagePath: `reading-copies/${documentId}.pdf`, originalName: 'livro.pdf', mimeType: 'application/pdf',
    sizeBytes: 119_025_823, tag: 'KNOWLEDGE_BASE', monitorId: 'monitor-1', subjectId: 's-1', topicId: null, topicLinks: [],
    originalObject: original,
  };
  const progress = (status: string, completedBatches: number, attemptsTotal: number, extra: Record<string, unknown> = {}) => ({
    runId: 'run-1', status, attemptsTotal, completedPages: completedBatches * 10, totalPages: 360,
    completedBatches, totalBatches: 36, retryable: true, errorMessage: null, ...extra,
  });

  await t.test('fatia CONTINUE: lê o original por referência, nunca baixa storagePath e reenfileira com chave do progresso', async () => {
    current = kbDocument;
    nextResult = progress('CONTINUE', 5, 5);
    await worker.process(documentId, { jobId: `${documentId}:process`, attempt: 1 });
    assert.ok(!events.includes('download-storagePath'), 'storagePath (cópia de leitura) nunca é baixado');
    assert.deepEqual(inspections[0]?.source, {
      version: 'document-original-ref/v1', provider: 'gcs', bucket: original.bucket, objectKey: original.objectKey,
      generation: '1734870000000001', sizeBytes: 119_025_823, sha256: sha,
    });
    const input = processInputs[0]!;
    assert.equal(input.fileBytes, undefined);
    assert.equal(input.contentHash, sha);
    assert.equal((input.batchPlan as unknown[]).length > 0, true);
    const { maxMs, ...slice } = input.slice as { maxMs: number };
    assert.deepEqual(slice, { maxBatches: 5, globalLimit: 1, parallelBatches: 1 });
    assert.ok(maxMs > 8 * 60_000 && maxMs <= 9 * 60_000, 'fatia + fila + lote cabem nos 30 min da entrega');
    assert.deepEqual(continuations, [{ generation: 'kb-run-1-5-36-5', delaySeconds: 5 }]);
    assert.ok(!events.includes('failed') && !events.includes('ready'));
  });

  await t.test('entrega repetida da mesma fatia gera a mesma chave: a fila descarta a duplicata', async () => {
    nextResult = progress('CONTINUE', 5, 5);
    await worker.process(documentId, { jobId: `${documentId}:process`, attempt: 2 });
    assert.equal(continuations.length, 2);
    assert.equal(continuations[1]!.generation, continuations[0]!.generation);
  });

  await t.test('outro executor com o lease (LOCKED): não reenfileira, não falha e não converte nada', async () => {
    nextResult = progress('LOCKED', 5, 5);
    await worker.process(documentId, { jobId: `${documentId}:process:kb-run-1-5-36-5`, attempt: 1 });
    assert.equal(continuations.length, 2);
    assert.ok(!events.includes('failed'));
  });

  await t.test('limite global (THROTTLED): espera o atraso configurado com chave que muda no tempo', async () => {
    nextResult = progress('THROTTLED', 5, 5);
    await worker.process(documentId, { jobId: 'x', attempt: 1 });
    const last = continuations.at(-1)!;
    assert.equal(last.delaySeconds, 60);
    assert.match(last.generation, /^kb-run-1-5-36-5-t\d+$/);
  });

  await t.test('reprocessar: o nome real da tarefa vira a chave de reinício, a mesma nas esperas por vaga', async () => {
    const { cloudTaskId } = await import('../../../core/tasks/task-queue.js');
    const before = continuations.length;
    noCapacity = 'JOB_QUEUE_TIMEOUT';
    await worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process:reprocess-1766650000000`), attempt: 1 });
    assert.equal(continuations.at(-1)!.generation, 'reprocess-1766650000000-espera-1');
    await worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process:reprocess-1766650000000-espera-1`), attempt: 1 });
    assert.equal(continuations.at(-1)!.generation, 'reprocess-1766650000000-espera-2');
    await worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process`), attempt: 1 });
    assert.match(continuations.at(-1)!.generation, /^inspecao-c{12}-\d+-espera-1$/);
    await assert.rejects(worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process:inspecao-x-1-espera-25`), attempt: 1 }), /sem vaga/);
    assert.equal(continuations.length, before + 3); assert.ok(!events.includes('failed') || failures.length > 0);
    for (const code of ['CLOUD_RUN_HTTP_429', 'CLOUD_RUN_HTTP_503', 'SUBMISSION_LOST']) {
      noCapacity = code;
      await worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process`), attempt: 5, finalAttempt: true });
      assert.match(continuations.at(-1)!.generation, /-espera-1$/);
    }
    noCapacity = 'INVALID_PDF';
    await assert.rejects(worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process`), attempt: 1 }), /sem vaga/);
    noCapacity = false; nextResult = progress('CONTINUE', 1, 1);
    await worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process:reprocess-1766650000000-espera-2`), attempt: 1 });
    assert.equal(processInputs.at(-1)!.explicitRestartKey, `reprocess-${documentId}-1766650000000`);
    await worker.process(documentId, { jobId: cloudTaskId('monitor-documents', `${documentId}:process:kb-run-1-1-36-1`), attempt: 1 });
    assert.equal(processInputs.at(-1)!.explicitRestartKey, undefined);
    failures.length = 0;
  });

  await t.test('última fatia: publica, marca READY e não reenfileira', async () => {
    nextResult = progress('READY_TO_PUBLISH', 36, 36);
    const before = continuations.length;
    await worker.process(documentId, { jobId: 'y', attempt: 1 });
    assert.equal(materialized, 1);
    assert.equal(events.at(-1), 'ready');
    assert.equal(continuations.length, before);
  });

  await t.test('livro concluído entregue de novo: não cria lotes nem reprocessa, só confirma READY', async () => {
    nextResult = progress('COMPLETED', 36, 36);
    const calls = processInputs.length;
    await worker.process(documentId, { jobId: 'z', attempt: 1 });
    assert.equal(processInputs.length, calls + 1);
    assert.equal(materialized, 1, 'geração já ativa: não materializa de novo');
    assert.equal(events.at(-1), 'ready');
  });

  await t.test('página só com imagem: publica como PARTIAL_SUCCESS citando a página, também na reentrega', async () => {
    manifests = [
      { pages: [{ pageNumber: 12, status: 'CONVERTED', textRecognition: 'NOT_RECOGNIZED' }, { pageNumber: 13, status: 'CONVERTED', textRecognition: 'RECOVERED_FULL_PAGE_OCR' }, { pageNumber: 14, status: 'VERIFIED_BLANK', blankEvidence: 'x' }] },
      { pages: [40, 41, 42].map((pageNumber) => ({ pageNumber, status: 'CONVERTED', textRecognition: 'NOT_RECOGNIZED' })) },
    ];
    for (const status of ['READY_TO_PUBLISH', 'COMPLETED']) {
      const before = events.filter((event) => event === 'ready').length;
      nextResult = progress(status, 36, 36);
      await worker.process(documentId, { jobId: status, attempt: 1 });
      assert.equal(events.at(-1), 'partial');
      assert.equal(events.filter((event) => event === 'ready').length, before, 'nunca vira READY em silêncio');
      assert.equal(warnings.at(-1), 'KNOWLEDGE_PAGES_WITHOUT_TEXT(4): 12, 40-42');
    }
    assert.equal(mapDocumentWarning(warnings.at(-1)), 'Não conseguimos ler texto em 4 páginas (12, 40 a 42), que parecem ter só imagem. O restante do documento já está disponível; confira essas páginas no arquivo original.');
    assert.match(String(mapDocumentWarning(pagesWithoutTextWarning([7]))), /na página 7, que parece ter só imagem/);
    const many = pagesWithoutTextWarning(Array.from({ length: 400 }, (_, index) => index * 2 + 1));
    assert.ok(many.length < 1000);
    assert.match(String(mapDocumentWarning(many)), /em 400 páginas \(1, 3, .* e outras\)/);
    manifests = [];
  });

  await t.test('página que falha no limite: erro definitivo com a página, mostrado ao professor', async () => {
    failures.length = 0;
    nextResult = progress('FAILED', 30, 40, { errorMessage: 'Não foi possível processar a página 301 do livro após 2 tentativa(s). As páginas já processadas foram preservadas; reenvie o arquivo ou remova essa(s) página(s).' });
    const error = await worker.process(documentId, { jobId: 'w', attempt: 1 }).catch((caught: unknown) => caught);
    assert.ok(error instanceof PermanentTaskError);
    assert.equal(isPermanentDocumentError(error), true);
    assert.match(String(professorFailureMessage(error)), /página 301/);
    assert.match(failures.at(-1) ?? '', /página 301/);
  });

  await t.test('livro grande fora da base de conhecimento: recusa definitiva e clara, sem inspeção', async () => {
    current = { ...kbDocument, tag: 'QUESTIONS' };
    const count = inspections.length;
    const error = await worker.process(documentId, { jobId: 'q', attempt: 1 }).catch((caught: unknown) => caught);
    assert.ok(error instanceof PermanentTaskError);
    assert.equal((error as Error).message, LARGE_BOOK_NOT_KNOWLEDGE_BASE_MESSAGE);
    assert.equal(professorFailureMessage(error), LARGE_BOOK_NOT_KNOWLEDGE_BASE_MESSAGE);
    assert.equal(inspections.length, count);
    assert.ok(!events.includes('download-storagePath'));
  });

  await t.test('chave de continuação nunca repete: lote concluído, nova tentativa ou divisão mudam a chave', () => {
    const keys = new Set([
      largeBookContinuationKey({ runId: 'r', status: 'CONTINUE', completedBatches: 5, totalBatches: 36, attemptsTotal: 5 }),
      largeBookContinuationKey({ runId: 'r', status: 'CONTINUE', completedBatches: 5, totalBatches: 36, attemptsTotal: 6 }),
      largeBookContinuationKey({ runId: 'r', status: 'CONTINUE', completedBatches: 5, totalBatches: 37, attemptsTotal: 6 }),
      largeBookContinuationKey({ runId: 'r', status: 'CONTINUE', completedBatches: 6, totalBatches: 37, attemptsTotal: 7 }),
    ]);
    assert.equal(keys.size, 4);
  });
});

test('fatia do livro: encurta para caber na entrega, com os prazos publicados, e nunca barra o primeiro lote', async () => {
  const { largeSliceMaxMs } = await import('../document-worker.service.js');
  assert.equal(largeSliceMaxMs({ configuredMs: 15 * 60_000, batchTimeoutMs: 660_000, elapsedMs: 0 }), 9 * 60_000);
  assert.equal(largeSliceMaxMs({ configuredMs: 180_000, batchTimeoutMs: 1_060_000, elapsedMs: 0 }), 140_000);
  assert.equal(largeSliceMaxMs({ configuredMs: 180_000, batchTimeoutMs: 1_500_000, elapsedMs: 600_000 }), 1);
});
