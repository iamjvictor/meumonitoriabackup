import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { KnowledgeProcessingRepository } from '../../repositories/knowledge-processing.repository.js';
import { KnowledgeBatchClientError, type KnowledgeSourceRef } from './doc-chunker/knowledge-batch.client.js';
import { planKnowledgeBatches } from './knowledge-batch-planner.js';
import { KnowledgeBatchProcessingService } from './knowledge-batch-processing.service.js';

const documentId = 'b66c921e-20c9-4fc1-81da-a24b7f5e98fa';
const teacherId = '1c5bf912-8b08-44df-92b5-a791f15f4d51';
const monitorId = 'cf16a4ef-9f82-4701-8890-8bc39c8077ee';
const runId = '2bd061c8-9b86-46b4-904f-d0fac1d8e057';
const sha = 'a'.repeat(64);
const source: KnowledgeSourceRef = {
  version: 'document-original-ref/v1', provider: 'gcs', bucket: 'mm-originals-test',
  objectKey: `originals/${teacherId}/${documentId}/f0f0f0f0-0000-4000-8000-000000000000.pdf`,
  generation: '1734870000000001', sizeBytes: 119_025_823, sha256: sha,
};

const nativePage = (pageNumber: number) => ({ pageNumber, widthPoints: 595, heightPoints: 842, nativeCharacterCount: 1800 });
const scannedPage = (pageNumber: number) => ({ pageNumber, widthPoints: 595, heightPoints: 842, nativeCharacterCount: 0 });

test('planner: native pages fill 20-page batches; scanned pages use the measured OCR limit', () => {
  const native = planKnowledgeBatches(Array.from({ length: 45 }, (_, i) => nativePage(i + 1)), { maxPages: 20, scannedPagesPerBatch: 10 });
  assert.deepEqual(native, [{ pageStart: 1, pageEnd: 20 }, { pageStart: 21, pageEnd: 40 }, { pageStart: 41, pageEnd: 45 }]);
  const scanned = planKnowledgeBatches(Array.from({ length: 25 }, (_, i) => scannedPage(i + 1)), { maxPages: 20, scannedPagesPerBatch: 10 });
  assert.deepEqual(scanned, [{ pageStart: 1, pageEnd: 10 }, { pageStart: 11, pageEnd: 20 }, { pageStart: 21, pageEnd: 25 }]);
});

test('planner: mixed book is deterministic, contiguous, covers every page and respects 20 pages', () => {
  const pages = Array.from({ length: 360 }, (_, i) => (i % 2 === 0 ? scannedPage(i + 1) : nativePage(i + 1)));
  const first = planKnowledgeBatches(pages, { maxPages: 20, scannedPagesPerBatch: 10 });
  const second = planKnowledgeBatches(pages, { maxPages: 20, scannedPagesPerBatch: 10 });
  assert.deepEqual(first, second);
  let next = 1;
  for (const batch of first) {
    assert.equal(batch.pageStart, next);
    assert.ok(batch.pageEnd - batch.pageStart + 1 <= 20);
    next = batch.pageEnd + 1;
  }
  assert.equal(next, 361);
});

test('planner: an oversized page forms its own batch instead of an empty one', () => {
  const poster = { pageNumber: 2, widthPoints: 595 * 4, heightPoints: 842 * 4, nativeCharacterCount: 0 };
  const plan = planKnowledgeBatches([scannedPage(1), poster, scannedPage(3)], { maxPages: 10, scannedPagesPerBatch: 2 });
  assert.deepEqual(plan, [{ pageStart: 1, pageEnd: 1 }, { pageStart: 2, pageEnd: 2 }, { pageStart: 3, pageEnd: 3 }]);
});

type FakeBatch = { id: string; pageStart: number; pageEnd: number; status: string; attempts: number; batchKey: string };

/** Repositório em memória com a mesma semântica observável do Prisma (lease, claim, split, finish). */
function fakeRepository(plan: Array<{ pageStart: number; pageEnd: number }>, options: { throttleAfter?: number } = {}) {
  const state = {
    status: 'QUEUED', leaseOwner: null as string | null, errorMessage: null as string | null, consumedSeconds: 0,
    batches: plan.map((range, index): FakeBatch => ({ id: `batch-${index + 1}`, ...range, status: 'PENDING', attempts: 0, batchKey: createHash('sha256').update(`${range.pageStart}-${range.pageEnd}`).digest('hex') })),
    createCalls: [] as Array<Record<string, unknown>>,
    claims: 0,
  };
  let splitSeq = 0;
  const repository = {
    async createOrResumeRun(input: Record<string, unknown>) { state.createCalls.push(input); return { id: runId, status: state.status }; },
    async acquireRunLease(_runId: string, owner: string) {
      if (state.leaseOwner || ['FAILED', 'READY_TO_PUBLISH', 'COMPLETED'].includes(state.status)) return null;
      state.leaseOwner = owner; state.status = 'RUNNING';
      return { runId, owner, expiresAt: new Date(Date.now() + 60_000) };
    },
    async recoverAbandonedBatches() {},
    async releaseRunLease() { state.leaseOwner = null; if (state.status === 'RUNNING') state.status = 'QUEUED'; },
    async claimNextBatch(_lease: unknown, claim: { globalLimit?: number } = {}) {
      if (claim.globalLimit !== undefined && options.throttleAfter !== undefined && state.claims >= options.throttleAfter) return 'THROTTLED';
      const next = state.batches.find((batch) => (batch.status === 'PENDING' || batch.status === 'FAILED') && batch.attempts < 2);
      if (!next) return null;
      state.claims += 1;
      next.status = 'RUNNING'; next.attempts += 1;
      return { ...next };
    },
    async heartbeat() { return true; },
    async findRunProgress() {
      return { id: runId, status: state.status, consumedSeconds: state.consumedSeconds, pageBudgetSeconds: 100_000, errorMessage: state.errorMessage, batches: state.batches.map((batch) => ({ ...batch })) };
    },
    async completeBatch(_lease: unknown, batchId: string) {
      const batch = state.batches.find(({ id }) => id === batchId)!;
      batch.status = 'COMPLETED';
      if (state.batches.every(({ status }) => status === 'COMPLETED')) { state.status = 'READY_TO_PUBLISH'; state.leaseOwner = null; }
      return true;
    },
    async failBatch(_lease: unknown, batchId: string) { state.batches.find(({ id }) => id === batchId)!.status = 'FAILED'; },
    async requeueUnstartedBatch(_lease: unknown, batchId: string) { const batch = state.batches.find(({ id }) => id === batchId)!; batch.status = 'PENDING'; batch.attempts -= 1; return true; },
    async finishRun(_lease: unknown, status: string, message?: string) { state.status = status; state.errorMessage = message ?? null; state.leaseOwner = null; },
    async splitFailedBatch(_lease: unknown, batchId: string) {
      const index = state.batches.findIndex(({ id }) => id === batchId);
      const batch = state.batches[index]!;
      if (batch.pageStart >= batch.pageEnd) return false;
      const middle = Math.floor((batch.pageStart + batch.pageEnd) / 2);
      const halves = [{ pageStart: batch.pageStart, pageEnd: middle }, { pageStart: middle + 1, pageEnd: batch.pageEnd }]
        .map((range) => ({ id: `split-${++splitSeq}`, ...range, status: 'PENDING', attempts: 0, batchKey: createHash('sha256').update(`s${range.pageStart}-${range.pageEnd}`).digest('hex') }));
      state.batches.splice(index, 1, ...halves);
      return true;
    },
  };
  return { state, repository: repository as unknown as KnowledgeProcessingRepository };
}

function fakeStorage() {
  const objects = new Map<string, Uint8Array>();
  return {
    async upload(path: string, bytes: Uint8Array) { if (objects.has(path)) return { error: { status: 400, statusCode: '409' } }; objects.set(path, bytes); return { error: null }; },
    async download(path: string) { const bytes = objects.get(path); return bytes ? { data: new Blob([Buffer.from(bytes)]), error: null } : { data: null, error: { message: 'missing' } }; },
  };
}

function okConversion(pageStart: number, pageEnd: number) {
  const artifact = Buffer.from(JSON.stringify({ pageStart, pageEnd }));
  return {
    artifact, artifactChecksum: createHash('sha256').update(artifact).digest('hex'), durationMs: 10,
    manifest: { parserVersion: 'docling-test', pages: [] },
  };
}

const baseInput = (plan: Array<{ pageStart: number; pageEnd: number }>, slice = { maxBatches: 2, maxMs: 60_000, globalLimit: 2 }) => ({
  documentId, teacherId, monitorId, contentHash: sha, configurationHash: 'b'.repeat(64), parserVersion: 'docling-test',
  profile: {}, pageCount: plan.at(-1)!.pageEnd, batchPlan: plan, source, slice,
});

test('slice: processes at most maxBatches, releases the lease and returns CONTINUE; next slice resumes without redoing batches', async () => {
  const plan = [{ pageStart: 1, pageEnd: 10 }, { pageStart: 11, pageEnd: 20 }, { pageStart: 21, pageEnd: 30 }];
  const { state, repository } = fakeRepository(plan);
  const converted: string[] = [];
  const service = new KnowledgeBatchProcessingService({
    repository, featureEnabled: true, storage: fakeStorage(),
    client: { async convert(input) {
      assert.deepEqual(input.source, source, 'o job recebe o original por referência');
      assert.equal(input.fileBytes, undefined, 'nenhum byte do PDF passa pelo worker');
      converted.push(`${input.pageStart}-${input.pageEnd}`);
      return okConversion(input.pageStart, input.pageEnd) as never;
    } },
  });

  const first = await service.process(baseInput(plan));
  assert.equal(first.status, 'CONTINUE');
  assert.equal(first.completedBatches, 2);
  assert.equal(state.leaseOwner, null, 'lease liberado para a continuação');

  const second = await service.process(baseInput(plan));
  assert.equal(second.status, 'READY_TO_PUBLISH');
  assert.deepEqual(converted, ['1-10', '11-20', '21-30'], 'cada lote convertido uma única vez');
  assert.deepEqual(state.createCalls[0]?.batchPlan, plan);
});

test('slice: a repeated delivery while another executor holds the lease returns LOCKED and converts nothing', async () => {
  const plan = [{ pageStart: 1, pageEnd: 10 }, { pageStart: 11, pageEnd: 20 }];
  const { state, repository } = fakeRepository(plan);
  state.leaseOwner = 'other-executor'; state.status = 'RUNNING';
  let conversions = 0;
  const service = new KnowledgeBatchProcessingService({
    repository, featureEnabled: true, lockRetryMs: 1, storage: fakeStorage(),
    client: { async convert() { conversions += 1; throw new Error('não deveria converter'); } },
  });
  const result = await service.process(baseInput(plan));
  assert.equal(result.status, 'LOCKED');
  assert.equal(conversions, 0);
});

test('slice: a completed book delivered again returns READY_TO_PUBLISH without new conversions or batches', async () => {
  const plan = [{ pageStart: 1, pageEnd: 10 }];
  const { state, repository } = fakeRepository(plan);
  state.status = 'READY_TO_PUBLISH'; state.batches[0]!.status = 'COMPLETED'; state.batches[0]!.attempts = 1;
  const service = new KnowledgeBatchProcessingService({
    repository, featureEnabled: true, storage: fakeStorage(),
    client: { async convert() { throw new Error('não deveria converter'); } },
  });
  const result = await service.process(baseInput(plan));
  assert.equal(result.status, 'READY_TO_PUBLISH');
  assert.equal(state.batches.length, 1);
});

test('slice: global limit reached returns THROTTLED and keeps the run resumable', async () => {
  const plan = [{ pageStart: 1, pageEnd: 10 }];
  const { state, repository } = fakeRepository(plan, { throttleAfter: 0 });
  const service = new KnowledgeBatchProcessingService({
    repository, featureEnabled: true, storage: fakeStorage(),
    client: { async convert() { throw new Error('não deveria converter'); } },
  });
  const result = await service.process(baseInput(plan));
  assert.equal(result.status, 'THROTTLED');
  assert.equal(state.leaseOwner, null);
  assert.equal(state.status, 'QUEUED');
});

test('slice: out of memory splits the batch at once and the halves are processed in later slices', async () => {
  const plan = [{ pageStart: 1, pageEnd: 10 }];
  const { state, repository } = fakeRepository(plan);
  const converted: string[] = [];
  const service = new KnowledgeBatchProcessingService({
    repository, featureEnabled: true, storage: fakeStorage(),
    client: { async convert(input) {
      if (input.pageEnd - input.pageStart + 1 > 5) throw new KnowledgeBatchClientError('BATCH_OUT_OF_MEMORY', 'sem memória', 502);
      converted.push(`${input.pageStart}-${input.pageEnd}`);
      return okConversion(input.pageStart, input.pageEnd) as never;
    } },
  });
  const first = await service.process(baseInput(plan));
  assert.equal(first.status, 'CONTINUE');
  assert.equal(first.totalBatches, 2, 'lote dividido em duas metades');
  const second = await service.process(baseInput(plan));
  assert.equal(second.status, 'READY_TO_PUBLISH');
  assert.deepEqual(converted, ['1-5', '6-10']);
  assert.deepEqual(state.batches.map(({ pageStart, pageEnd }) => [pageStart, pageEnd]), [[1, 5], [6, 10]]);
});

test('slice: a single page that keeps failing ends the run with a message that names the page', async () => {
  const plan = [{ pageStart: 1, pageEnd: 1 }];
  const { repository } = fakeRepository(plan);
  const service = new KnowledgeBatchProcessingService({
    repository, featureEnabled: true, storage: fakeStorage(),
    client: { async convert() { throw new KnowledgeBatchClientError('BATCH_PROCESS_FAILED', 'falhou', 502); } },
  });
  const first = await service.process(baseInput(plan));
  assert.equal(first.status, 'CONTINUE', 'primeira falha: nova tentativa na próxima fatia');
  const second = await service.process(baseInput(plan));
  assert.equal(second.status, 'FAILED');
  assert.match(second.errorMessage ?? '', /^Não foi possível processar a página 1 do livro após 2 tentativa/);
  assert.doesNotMatch(second.errorMessage ?? '', /BATCH_|gs:\/\/|originals\//, 'sem código interno nem caminho do arquivo');
});

const tenPages = Array.from({ length: 9 }, (_, index) => ({ pageStart: index * 10 + 1, pageEnd: index * 10 + 10 }));
const parallelSlice = { maxBatches: 5, maxMs: 60_000, globalLimit: 6, parallelBatches: 4 };

test('lotes em paralelo: respeita o limite, converte cada um uma vez e fecha a execução', async () => {
  const { repository } = fakeRepository(tenPages);
  let running = 0; let peak = 0; const converted: number[] = [];
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) {
    peak = Math.max(peak, ++running); converted.push(input.pageStart);
    await new Promise((resolve) => setTimeout(resolve, 5)); running -= 1;
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  const result = await service.process(baseInput(tenPages, parallelSlice));
  assert.equal(result.status, 'READY_TO_PUBLISH'); assert.equal(peak, 4);
  assert.deepEqual(converted.sort((a, b) => a - b), tenPages.map(({ pageStart }) => pageStart));
});

test('teto global dividido com outro material: usa só as vagas que sobram, sem parar nem passar do teto', async () => {
  const { state, repository } = fakeRepository(tenPages);
  const claim = repository.claimNextBatch.bind(repository);
  repository.claimNextBatch = (async (lease, options) => state.batches.filter(({ status }) => status === 'RUNNING').length + 2 >= options!.globalLimit! ? 'THROTTLED' as const : claim(lease, options)) as typeof repository.claimNextBatch;
  let running = 0; let peak = 0;
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) {
    peak = Math.max(peak, ++running); await new Promise((resolve) => setTimeout(resolve, 5)); running -= 1;
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  const result = await service.process(baseInput(tenPages, { ...parallelSlice, globalLimit: 4 }));
  assert.equal(result.status, 'READY_TO_PUBLISH'); assert.equal(peak, 2);
});

test('nuvem sem vaga não gasta tentativa nem reprova o livro: espera e continua', async () => {
  const { state, repository } = fakeRepository(tenPages);
  let full = true;
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) {
    if (full) throw new KnowledgeBatchClientError('JOB_QUEUE_TIMEOUT', 'sem vaga', 504);
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  for (let slice = 0; slice < 4; slice += 1) assert.equal((await service.process(baseInput(tenPages, parallelSlice))).status, 'THROTTLED');
  assert.ok(state.batches.every(({ status, attempts }) => status === 'PENDING' && attempts === 0)); assert.equal(state.batches.length, tenPages.length);
  full = false;
  assert.equal((await service.process(baseInput(tenPages, parallelSlice))).status, 'READY_TO_PUBLISH');
});

test('falha em um lote paralelo: os outros em andamento terminam salvos e a execução segue na próxima fatia', async () => {
  const { state, repository } = fakeRepository(tenPages);
  let failed = false;
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) {
    await new Promise((resolve) => setTimeout(resolve, input.pageStart === 11 ? 2 : 10));
    if (input.pageStart === 11 && !failed) { failed = true; throw new Error('queda passageira'); }
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  const first = await service.process(baseInput(tenPages, parallelSlice));
  assert.equal(first.status, 'CONTINUE'); assert.equal(first.completedBatches, 3); assert.equal(state.leaseOwner, null);
  assert.ok(state.batches.every(({ status }) => status !== 'RUNNING'), 'nenhum lote fica preso em andamento');
  const second = await service.process(baseInput(tenPages, parallelSlice));
  assert.equal(second.status, 'READY_TO_PUBLISH');
});

test('dois lotes sem memória ao mesmo tempo: os dois são divididos', async () => {
  const plan = tenPages.slice(0, 2);
  const { state, repository } = fakeRepository(plan);
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (input.pageEnd - input.pageStart === 9) throw new KnowledgeBatchClientError('BATCH_OUT_OF_MEMORY', 'sem memória', 500);
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  assert.equal((await service.process(baseInput(plan, parallelSlice))).status, 'CONTINUE');
  assert.equal(state.batches.length, 4);
  assert.equal((await service.process(baseInput(plan, parallelSlice))).status, 'READY_TO_PUBLISH');
});

test('uma queda de rede na prova de vida não descarta os lotes em andamento', async () => {
  const { repository } = fakeRepository(tenPages.slice(0, 3));
  let beats = 0;
  (repository as unknown as { heartbeat: () => Promise<boolean> }).heartbeat = async () => { beats += 1; if (beats <= 2) throw new Error('rede'); return true; };
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), heartbeatIntervalMs: 2, client: { async convert(input) {
    await new Promise((resolve) => setTimeout(resolve, 12));
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  assert.equal((await service.process(baseInput(tenPages.slice(0, 3), parallelSlice))).status, 'READY_TO_PUBLISH');
});

test('banco falha ao pegar um lote: a execução fica retomável, a fila repete e nada é reprovado', async () => {
  const { state, repository } = fakeRepository(tenPages.slice(0, 2));
  const claim = repository.claimNextBatch.bind(repository); let down = true;
  (repository as unknown as { claimNextBatch: unknown }).claimNextBatch = async (...args: Parameters<typeof claim>) => { if (down) { down = false; throw new Error('banco fora'); } return claim(...args); };
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) { return okConversion(input.pageStart, input.pageEnd) as never; } } });
  await assert.rejects(service.process(baseInput(tenPages.slice(0, 2))), /banco fora/);
  assert.equal(state.status, 'QUEUED'); assert.equal(state.leaseOwner, null);
  assert.equal((await service.process(baseInput(tenPages.slice(0, 2)))).status, 'READY_TO_PUBLISH');
});

test('entrega cancelada no meio do lote (troca de versão) não gasta tentativa, quantas vezes for', async () => {
  const plan = tenPages.slice(0, 1);
  const { state, repository } = fakeRepository(plan);
  let interrupted = true; let abort = new AbortController();
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) {
    if (interrupted) { abort.abort(); throw new Error('cancelado'); }
    return okConversion(input.pageStart, input.pageEnd) as never;
  } } });
  for (let round = 0; round < 3; round += 1) {
    abort = new AbortController();
    assert.equal((await service.process({ ...baseInput(plan, parallelSlice), signal: abort.signal })).status, 'QUEUED');
    assert.equal(state.batches[0]!.attempts, 0);
  }
  interrupted = false;
  assert.equal((await service.process(baseInput(plan, parallelSlice))).status, 'READY_TO_PUBLISH');
});

test('só restam lotes sem tentativa: encerra com a página, em vez de continuar para sempre', async () => {
  const plan = tenPages.slice(0, 2);
  const { state, repository } = fakeRepository(plan);
  Object.assign(state.batches[0]!, { status: 'FAILED', attempts: 2 }); state.batches[1]!.status = 'COMPLETED';
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert() { throw new Error('não deveria converter'); } } });
  const result = await service.process(baseInput(plan, parallelSlice));
  assert.equal(result.status, 'FAILED'); assert.match(String(result.errorMessage), /páginas 1 a 10/);
});

test('Cloud Run recusando pedidos (429/503) espera sem gastar tentativa', async () => {
  const { state, repository } = fakeRepository(tenPages.slice(0, 2));
  const codes = ['CLOUD_RUN_HTTP_429', 'CLOUD_RUN_HTTP_503'];
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), client: { async convert(input) { throw new KnowledgeBatchClientError(codes[input.pageStart === 1 ? 0 : 1]!, 'recusado', 502); } } });
  for (let slice = 0; slice < 3; slice += 1) assert.equal((await service.process(baseInput(tenPages.slice(0, 2), parallelSlice))).status, 'THROTTLED');
  assert.ok(state.batches.every(({ attempts }) => attempts === 0));
});

test('dono da execução caiu sem liberar: a nova entrega espera o lease vencer e segue', async () => {
  const plan = tenPages.slice(0, 1); const { state, repository } = fakeRepository(plan);
  state.leaseOwner = 'caiu'; state.status = 'RUNNING';
  setTimeout(() => { state.leaseOwner = null; }, 8);
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage: fakeStorage(), lockRetryMs: 4, client: { async convert(input) { return okConversion(input.pageStart, input.pageEnd) as never; } } });
  assert.equal((await service.process(baseInput(plan, parallelSlice))).status, 'READY_TO_PUBLISH');
});

test('banco ou Storage falha depois da leitura: não gasta tentativa e aproveita o que foi lido', async () => {
  const plan = tenPages.slice(0, 1); const { state, repository } = fakeRepository(plan);
  const complete = repository.completeBatch.bind(repository); let bank = 3;
  (repository as unknown as { completeBatch: unknown }).completeBatch = async (...args: Parameters<typeof complete>) => { if (bank-- > 0) throw new Error('banco fora'); return complete(...args); };
  const storage = fakeStorage(); const upload = storage.upload; let glitches = 2;
  storage.upload = async (path, bytes) => (glitches-- > 0 ? { error: { status: 503, statusCode: '503' } } as never : upload(path, bytes));
  const service = new KnowledgeBatchProcessingService({ repository, featureEnabled: true, storage, storageRetryMs: 1, client: { async convert(input) { return okConversion(input.pageStart, input.pageEnd) as never; } } });
  for (let round = 0; round < 3; round += 1) { assert.equal((await service.process(baseInput(plan, parallelSlice))).status, 'THROTTLED'); assert.equal(state.batches[0]!.attempts, 0); }
  assert.equal((await service.process(baseInput(plan, parallelSlice))).status, 'READY_TO_PUBLISH');
});
