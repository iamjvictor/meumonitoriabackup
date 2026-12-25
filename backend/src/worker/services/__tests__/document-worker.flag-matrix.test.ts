import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import test from 'node:test';

process.env.KNOWLEDGE_BATCH_SIZE = '10';
// Com mínimo de 20 páginas, só um PDF pequeno com página sem texto iria para lotes: exercita a inspeção de verdade.
process.env.KNOWLEDGE_BATCH_MIN_PAGES = '20';
process.env.DOCUMENT_INGESTION_V3_ENABLED = 'false';
process.env.DOCUMENT_VISUAL_ASSETS_ENABLED = 'false';
process.env.DOCUMENT_TEXT_SOURCE = 'docling';
process.env.DOCUMENT_CHUNKER_BASE_URL = 'http://127.0.0.1:9';

type Kind = 'TEXT' | 'IMAGE';
/** PDF mínimo válido: página com texto nativo ou só com uma imagem de tela cheia. */
function pdf(pages: Kind[]) {
  const objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\nA\nendstream'];
  const kids = pages.map((kind) => {
    const content = kind === 'TEXT' ? 'BT /F1 12 Tf 56 700 Td (Texto nativo da pagina) Tj ET' : 'q 595 0 0 842 0 0 cm /Im1 Do Q';
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents ${objects.length} 0 R >>`);
    return `${objects.length} 0 R`;
  });
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`;
  let body = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => { const at = body.length; body += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${body}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`, 'latin1');
}

const PDFS = {
  'nativo': pdf(['TEXT', 'TEXT', 'TEXT']),
  'capa em imagem': pdf(['IMAGE', 'TEXT', 'TEXT']),
  'escaneado': pdf(['IMAGE', 'IMAGE', 'IMAGE']),
};
const FLAGS = {
  'todas desligadas': { originalRefEnabled: false, knowledgeBatchProcessingEnabled: false, smallPdfBatchEnabled: false },
  'só livros grandes': { originalRefEnabled: true, knowledgeBatchProcessingEnabled: true, smallPdfBatchEnabled: false },
  'as duas': { originalRefEnabled: true, knowledgeBatchProcessingEnabled: true, smallPdfBatchEnabled: true },
};

test('matriz de flags: livro grande ligado não muda o caminho do PDF pequeno', async (t) => {
  let events: string[] = [];
  let current: Record<string, unknown> = {};
  let bytes = PDFS.nativo;

  await t.mock.module('../../../lib/prisma.js', { namedExports: { prisma: {
    monitorDocument: { async findFirst() { return { teacherId: 'teacher-1' }; } },
    knowledgeProcessingBatch: { async findMany() { return []; } },
  } } });
  await t.mock.module('../../../repositories/document-worker.repository.js', { namedExports: {
    async findDocumentForProcessing() { return current; },
    async markDocumentProcessing() { events.push('processing'); },
    async markDocumentReady() { events.push('ready'); },
    async markDocumentFailed(_id: string, message: string) { events.push(`failed:${message}`); },
    async markDocumentPartialSuccess() { events.push('partial'); },
    async markDocumentNeedsOcr() { events.push('needs-ocr'); },
    async findReusableDoclingChunks() { events.push('cache-lookup'); return { reusable: false, chunkCount: 0, chunks: [] }; },
    async saveDoclingChunks() { events.push('save-chunks'); return { savedCount: 1, reused: false, chunkIds: ['c-1'] }; },
    async findDocumentBlocksForChunking() { return []; }, async saveExtractedChunks() { return { savedCount: 0, reused: false, chunkIds: [] }; },
    async findChunkForFlashcardGeneration() { return null; }, async findFlashcardGenerationChunkIds() { return []; },
  } });
  await t.mock.module('../../../repositories/document-processing-job.repository.js', { namedExports: {
    DOCUMENT_PROCESSING_VERSION: 4, async ensureDocumentProcessingJobs() {}, async updateDocumentProcessingStage() {},
    async startDocumentProcessingJob(_id: string, operation: string) { events.push(`start:${operation}`); },
    async completeDocumentProcessingJob(_id: string, operation: string) { events.push(`complete:${operation}`); },
    async failDocumentProcessingJob(_id: string, operation: string) { events.push(`fail:${operation}`); },
    async skipDocumentProcessingJob(_id: string, operation: string) { events.push(`skip:${operation}`); },
  } });
  await t.mock.module('../../../lib/supabase.js', { namedExports: { supabaseAdmin: { storage: { from() { return { async download() {
    events.push('download'); return { data: new Blob([new Uint8Array(bytes)]), error: null };
  } }; } } } } });
  await t.mock.module('../processing-time-report.service.js', { namedExports: { async appendProcessingTimeReport() {}, async appendProcessingStageReport() {}, formatDuration() { return '0s'; } } });
  await t.mock.module('../chunk.service.js', { namedExports: { ChunkService: class {} } });
  await t.mock.module('../document-text-extraction.service.js', { namedExports: { DocumentTextExtractionService: class {} } });
  await t.mock.module('../document-block-detection.service.js', { namedExports: { DocumentBlockDetectionService: class {} } });
  await t.mock.module('../embedding.service.js', { namedExports: { EmbeddingService: class { async processDocument() { events.push('embeddings'); return { chunkCount: 1, batchCount: 1 }; } }, logDocumentChunkContent() {} } });
  await t.mock.module('../question-extraction.service.js', { namedExports: { QuestionExtractionService: class {} } });
  await t.mock.module('../topic-profile-generation.service.js', { namedExports: { TopicProfileGenerationService: class {} } });
  await t.mock.module('../knowledge-batch-processing.service.js', { namedExports: { createKnowledgeBatchProcessingService() { throw new Error('o serviço injetado deve ser usado'); } } });
  await t.mock.module('../knowledge-generation-materializer.service.js', { namedExports: { KnowledgeGenerationMaterializerService: class {} } });

  const { DocumentWorkerService, getPdfPageCount } = await import('../document-worker.service.js');
  const chunkerInputs: Array<Record<string, unknown>> = [];
  const batchInputs: Array<Record<string, unknown>> = [];

  const run = async (flags: Record<string, boolean>, document: Record<string, unknown> = {}) => {
    events = [];
    current = { id: 'd-1', storagePath: 'documents/d-1.pdf', originalName: 'a.pdf', mimeType: 'application/pdf', sizeBytes: bytes.length, tag: 'KNOWLEDGE_BASE', monitorId: 'm-1', subjectId: 's-1', topicId: null, topicLinks: [], ...document };
    const worker = new DocumentWorkerService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {
      ...flags,
      countPdfPages: async (input: Uint8Array) => { events.push('count-pages'); return getPdfPageCount(input); },
      docChunkerClient: { async chunk(input: Record<string, unknown>) {
        events.push('single-parse'); chunkerInputs.push(input);
        return { doc_hash: input.expectedSha256, engine: 'docling', tokenizer_id: 't', chunker_version: 'v', page_count: 3, chunks: [{ index: 0, text: 'x', raw_text: 'x', headings: [], pages: [1], type: 'text', tokens: 1, provenance: [] }] };
      } },
      docChunkerV2Client: null,
      saveDoclingChunks: async () => { events.push('save-chunks'); return { savedCount: 1, reused: false, chunkIds: ['c-1'] }; },
      embeddingService: undefined,
      knowledgeInspector: { async inspect() { events.push('inspect-original'); throw new Error('INSPECT_REACHED'); } },
      knowledgeBatchProcessingService: { async process(input: Record<string, unknown>) {
        events.push('batches'); batchInputs.push(input);
        return { runId: 'r-1', status: 'READY_TO_PUBLISH', completedPages: 3, totalPages: 3, completedBatches: 1, totalBatches: 1, retryable: false };
      } },
      knowledgeGenerationMaterializer: { async materializeAndPublish() { return { generationId: 'g-1', status: 'COMPLETED', pageCount: 3, chunkCount: 1, assetCount: 0, coveredPages: 3 }; } },
    } as never);
    (worker as unknown as { embeddingService: unknown }).embeddingService = { async processDocument() { events.push('embeddings'); return { chunkCount: 1, batchCount: 1 }; } };
    await worker.process('d-1', { jobId: 'j-1', attempt: 1 }).catch((error: Error) => { events.push(`error:${error.message}`); });
    return events;
  };

  const finished = (list: string[]) => list.includes('ready') && !list.some((event) => /^(error|failed|fail|partial)/.test(event));
  for (const [name, content] of Object.entries(PDFS)) {
    await t.test(`PDF pequeno ${name}`, async () => {
      bytes = content;
      const before = await run(FLAGS['todas desligadas']);
      assert.ok(before.includes('single-parse') && finished(before), before.join(','));
      assert.ok(!before.includes('batches') && !before.includes('count-pages'));

      const onlyLarge = await run(FLAGS['só livros grandes']);
      assert.deepEqual(onlyLarge, before, 'mesmas etapas, na mesma ordem, sem contar páginas nem abrir o PDF a mais');
      const [first, second] = chunkerInputs.slice(-2) as [Record<string, unknown>, Record<string, unknown>];
      assert.deepEqual({ ...second, fileBytes: null }, { ...first, fileBytes: null }, 'mesmo pedido ao parser');
      assert.equal(createHash('sha256').update(second.fileBytes as Uint8Array).digest('hex'), second.expectedSha256);

      const both = await run(FLAGS['as duas']);
      assert.ok(both.includes('count-pages'));
      const expected = name === 'nativo' ? 'single-parse' : 'batches';
      assert.ok(both.includes(expected) && !both.includes(expected === 'batches' ? 'single-parse' : 'batches'), both.join(','));
      assert.ok(finished(both), both.join(','));
    });
  }
  assert.equal(batchInputs.length, 2, 'só a combinação com a opção própria usou lotes');

  await t.test('livro grande entra pela inspeção do original mesmo com os lotes de PDF pequeno desligados', async () => {
    const originalObject = { provider: 'gcs', bucket: 'b', objectKey: 'k', generation: 1n, sizeBytes: 119_000_000n, sha256: 'c'.repeat(64) };
    const on = await run(FLAGS['só livros grandes'], { originalObject });
    assert.ok(on.includes('inspect-original') && !on.includes('download') && !on.includes('single-parse'), on.join(','));
    const off = await run(FLAGS['todas desligadas'], { originalObject });
    assert.ok(!off.includes('inspect-original') && !off.includes('download') && off.some((event) => event.startsWith('error:')), off.join(','));
  });
});

test('ambiente: a opção dos PDFs pequenos nasce desligada, é independente e exige o motor de lotes', () => {
  const load = (extra: Record<string, string>) => {
    const { KNOWLEDGE_SMALL_PDF_BATCH_ENABLED: _small, KNOWLEDGE_BATCH_PROCESSING_ENABLED: _engine, KNOWLEDGE_LARGE_GLOBAL_CONCURRENCY: _limit, ...base } = process.env;
    const code = `import { env } from './src/config/env.ts'; import { TASK_QUEUE_RETRY_POLICY as p } from './src/core/tasks/task-queue.ts';
      console.log('RESULT' + JSON.stringify([env.KNOWLEDGE_BATCH_PROCESSING_ENABLED, env.KNOWLEDGE_SMALL_PDF_BATCH_ENABLED, env.KNOWLEDGE_LARGE_GLOBAL_CONCURRENCY < p['monitor-documents'].maxConcurrentDispatches]));`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: { ...base, ...extra }, encoding: 'utf8' });
    return { ok: child.status === 0, output: child.stdout + child.stderr, value: /RESULT(.*)/.exec(child.stdout)?.[1] };
  };
  assert.equal(load({}).value, '[false,false,true]', 'padrões; o limite de livros grandes deixa uma vaga da fila livre');
  assert.equal(load({ KNOWLEDGE_BATCH_PROCESSING_ENABLED: 'true' }).value, '[true,false,true]');
  assert.equal(load({ KNOWLEDGE_BATCH_PROCESSING_ENABLED: 'true', KNOWLEDGE_SMALL_PDF_BATCH_ENABLED: 'true' }).value, '[true,true,true]');
  const invalid = load({ KNOWLEDGE_SMALL_PDF_BATCH_ENABLED: 'true' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.output, /KNOWLEDGE_BATCH_PROCESSING_ENABLED/);
});
