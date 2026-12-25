/**
 * Postgres real (descartável): KNOWLEDGE_DB_TEST_URL == DATABASE_URL. Nunca apontar para hmg/prod.
 * Cobre o que os testes com repositório em memória não provam: create aninhado do original, plano de lotes persistido,
 * reentrega/reenfileiramento sem duplicar lotes, limite global com advisory lock e divisão de lote no banco.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.KNOWLEDGE_DB_TEST_URL;
const skip = !(url && process.env.DATABASE_URL === url) && 'defina KNOWLEDGE_DB_TEST_URL igual a DATABASE_URL (banco descartável)';

async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try { await client.query('SET session_replication_role = replica'); return (await client.query(query, params)).rows as T[]; } finally { await client.end(); }
}

async function scope() {
  const teacherId = randomUUID(); const monitorId = randomUUID(); const subjectId = randomUUID(); const tag = teacherId.slice(0, 8);
  await sql(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1, $2, 'Prof Teste', $3, $4, 'Teste', $4, now(), now())`, [teacherId, randomUUID(), `t-${tag}@example.test`, `t-${tag}`]);
  await sql(`INSERT INTO monitors (id, teacher_id, name, updated_at) VALUES ($1, $2, 'Monitor teste', now())`, [monitorId, teacherId]);
  await sql(`INSERT INTO monitor_subjects (id, monitor_id, name, position, updated_at) VALUES ($1, $2, 'Matéria', 0, now())`, [subjectId, monitorId]);
  return { teacherId, monitorId, subjectId };
}

const original = (teacherId: string, documentId: string) => ({
  version: 'document-original-ref/v1' as const, provider: 'gcs' as const, bucket: 'mm-originals-test',
  objectKey: `originals/${teacherId}/${documentId}/${randomUUID()}.pdf`, generation: '1734870000000001',
  sizeBytes: 119_025_823, sha256: 'a'.repeat(64), contentType: 'application/pdf' as const,
});

async function newLargeDocument() {
  const { DocumentRepository } = await import('../../../repositories/document.repository.js');
  const s = await scope(); const documentId = randomUUID(); const ref = original(s.teacherId, documentId);
  await new DocumentRepository().createFromStoredObject({ documentId, ...s, topicId: null, tag: 'knowledge' as const, originalName: 'livro.pdf', storagePath: `${s.teacherId}/leitura.pdf`, mimeType: 'application/pdf', sizeBytes: ref.sizeBytes, original: ref });
  return { ...s, documentId, ref };
}

function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  return {
    async upload(path: string, bytes: Uint8Array) { if (objects.has(path)) return { error: { status: 400, statusCode: '409' } }; objects.set(path, bytes); return { error: null }; },
    async download(path: string) { const bytes = objects.get(path); return bytes ? { data: new Blob([Buffer.from(bytes)]), error: null } : { data: null, error: { message: 'missing' } }; },
  };
}

function okConversion(pageStart: number, pageEnd: number) {
  const artifact = Buffer.from(JSON.stringify({ pageStart, pageEnd }));
  return { artifact, artifactChecksum: createHash('sha256').update(artifact).digest('hex'), durationMs: 5, manifest: { parserVersion: 'docling-test', pages: [] } };
}

const plan10 = (pages: number) => Array.from({ length: Math.ceil(pages / 10) }, (_, i) => ({ pageStart: i * 10 + 1, pageEnd: Math.min(pages, i * 10 + 10) }));

function input(doc: Awaited<ReturnType<typeof newLargeDocument>>, plan: Array<{ pageStart: number; pageEnd: number }>, slice: { maxBatches: number; maxMs: number; globalLimit: number }) {
  return {
    documentId: doc.documentId, teacherId: doc.teacherId, monitorId: doc.monitorId, contentHash: doc.ref.sha256, configurationHash: 'b'.repeat(64),
    parserVersion: 'docling-test', profile: {}, pageCount: plan.at(-1)!.pageEnd, batchPlan: plan, pageBudgetSeconds: 14_400, slice,
    source: { version: 'document-original-ref/v1' as const, provider: 'gcs' as const, bucket: doc.ref.bucket, objectKey: doc.ref.objectKey, generation: doc.ref.generation, sizeBytes: doc.ref.sizeBytes, sha256: doc.ref.sha256 },
  };
}

const batchesOf = (documentId: string) => sql<{ page_start: number; page_end: number; status: string; attempts: number }>('SELECT page_start, page_end, status, attempts FROM knowledge_processing_batches WHERE document_id = $1 ORDER BY page_start', [documentId]);
const runsOf = (documentId: string) => sql<{ id: string; status: string }>('SELECT id, status FROM knowledge_processing_runs WHERE document_id = $1', [documentId]);

test('upload: documento e original nascem na mesma transação; confirmação repetida não duplica; conflito de chave não deixa documento órfão', { skip }, async () => {
  const { DocumentRepository } = await import('../../../repositories/document.repository.js');
  const doc = await newLargeDocument();
  const rows = await sql<{ generation: string; size_bytes: string; sha256: string; object_key: string }>('SELECT generation::text, size_bytes::text, sha256, object_key FROM document_original_objects WHERE document_id = $1', [doc.documentId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.generation, '1734870000000001', 'geração BIGINT sem perda de precisão');
  assert.equal(rows[0]!.size_bytes, '119025823');
  assert.equal(rows[0]!.sha256, 'a'.repeat(64));

  const repo = new DocumentRepository();
  const again = await repo.createFromStoredObject({ documentId: doc.documentId, teacherId: doc.teacherId, monitorId: doc.monitorId, subjectId: doc.subjectId, topicId: null, tag: 'knowledge' as const, originalName: 'livro.pdf', storagePath: 'x', mimeType: 'application/pdf', sizeBytes: 1, original: doc.ref });
  assert.equal(again.id, doc.documentId);
  assert.equal((await sql('SELECT 1 FROM document_original_objects WHERE document_id = $1', [doc.documentId])).length, 1);

  const otherId = randomUUID();
  await assert.rejects(repo.createFromStoredObject({ documentId: otherId, teacherId: doc.teacherId, monitorId: doc.monitorId, subjectId: doc.subjectId, topicId: null, tag: 'knowledge' as const, originalName: 'outro.pdf', storagePath: 'y', mimeType: 'application/pdf', sizeBytes: 1, original: { ...doc.ref } }));
  assert.equal((await sql('SELECT 1 FROM monitor_documents WHERE id = $1', [otherId])).length, 0, 'rollback: sem documento sem original');

  const { findDocumentForProcessing } = await import('../../../repositories/document-worker.repository.js');
  const forWorker = await findDocumentForProcessing(doc.documentId);
  assert.equal(forWorker?.originalObject?.objectKey, doc.ref.objectKey);
  assert.equal(forWorker?.originalObject?.generation?.toString(), doc.ref.generation);
});

test('lotes: fatias retomam o plano persistido; reentregas e reenvios não reiniciam nem duplicam lotes', { skip }, async () => {
  const { KnowledgeBatchProcessingService } = await import('../knowledge-batch-processing.service.js');
  const { KnowledgeProcessingRepository } = await import('../../../repositories/knowledge-processing.repository.js');
  const doc = await newLargeDocument();
  const plan = plan10(40);
  const converted: string[] = [];
  const service = new KnowledgeBatchProcessingService({
    repository: new KnowledgeProcessingRepository(), featureEnabled: true, storage: memoryStorage(),
    client: { async convert(i: any) { assert.equal(i.fileBytes, undefined); converted.push(`${i.pageStart}-${i.pageEnd}`); return okConversion(i.pageStart, i.pageEnd) as never; } },
  });
  const slice = { maxBatches: 2, maxMs: 60_000, globalLimit: 2 };

  const first = await service.process(input(doc, plan, slice));
  assert.equal(first.status, 'CONTINUE');
  // Reenvio simulado com plano diferente: o plano persistido vence; nada é reiniciado.
  const replanned = await service.process(input(doc, plan10(40).flatMap((b) => [{ pageStart: b.pageStart, pageEnd: b.pageStart + 4 }, { pageStart: b.pageStart + 5, pageEnd: b.pageEnd }]), slice));
  const after = await batchesOf(doc.documentId);
  assert.equal(after.length, 4, 'plano persistido não muda');
  assert.equal(replanned.status, 'READY_TO_PUBLISH', 'segunda fatia termina os 2 lotes restantes do plano original');

  let last = replanned;
  for (let i = 0; i < 5 && last.status !== 'READY_TO_PUBLISH'; i += 1) last = await service.process(input(doc, plan, slice));
  assert.equal(last.status, 'READY_TO_PUBLISH');
  assert.deepEqual(converted, ['1-10', '11-20', '21-30', '31-40'], 'cada lote convertido uma vez');

  const done = await service.process(input(doc, plan, slice));
  assert.equal(done.status, 'READY_TO_PUBLISH', 'livro pronto entregue de novo não reabre');
  assert.equal(converted.length, 4);
  assert.equal((await runsOf(doc.documentId)).length, 1, 'uma única execução');
  assert.ok((await batchesOf(doc.documentId)).every((b) => b.status === 'COMPLETED' && b.attempts === 1));
});

test('lotes: duas entregas simultâneas do mesmo livro não convertem o mesmo lote duas vezes', { skip }, async () => {
  const { KnowledgeBatchProcessingService } = await import('../knowledge-batch-processing.service.js');
  const { KnowledgeProcessingRepository } = await import('../../../repositories/knowledge-processing.repository.js');
  const doc = await newLargeDocument();
  const plan = plan10(30);
  const converted: string[] = [];
  const make = () => new KnowledgeBatchProcessingService({
    repository: new KnowledgeProcessingRepository(), featureEnabled: true, storage: memoryStorage(),
    client: { async convert(i: any) { converted.push(`${i.pageStart}-${i.pageEnd}`); await new Promise((r) => setTimeout(r, 50)); return okConversion(i.pageStart, i.pageEnd) as never; } },
  });
  const slice = { maxBatches: 5, maxMs: 60_000, globalLimit: 2 };
  const results = await Promise.all([make().process(input(doc, plan, slice)), make().process(input(doc, plan, slice))]);
  const statuses = results.map((r) => r.status).sort();
  assert.ok(statuses.includes('LOCKED') || statuses.includes('READY_TO_PUBLISH'), statuses.join(','));
  assert.equal(new Set(converted).size, converted.length, `sem conversão repetida: ${converted.join(',')}`);
  assert.equal((await runsOf(doc.documentId)).length, 1);
});

test('limite global: com outro livro ocupando a vaga, a fatia devolve THROTTLED sem converter e sem perder o lease', { skip }, async () => {
  const { KnowledgeBatchProcessingService } = await import('../knowledge-batch-processing.service.js');
  const { KnowledgeProcessingRepository } = await import('../../../repositories/knowledge-processing.repository.js');
  const repo = new KnowledgeProcessingRepository();
  const busy = await newLargeDocument();
  const plan = plan10(20);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const busyStarted = new Promise<void>((resolve) => { started = resolve; });
  const busyService = new KnowledgeBatchProcessingService({
    repository: repo, featureEnabled: true, storage: memoryStorage(),
    client: { async convert(i: any) { started(); await hold; return okConversion(i.pageStart, i.pageEnd) as never; } },
  });
  const busyRun = busyService.process(input(busy, plan, { maxBatches: 1, maxMs: 60_000, globalLimit: 1 }));
  await busyStarted;

  const waiting = await newLargeDocument();
  let conversions = 0;
  const waitingService = new KnowledgeBatchProcessingService({
    repository: repo, featureEnabled: true, storage: memoryStorage(),
    client: { async convert() { conversions += 1; throw new Error('não deveria converter'); } },
  });
  const throttled = await waitingService.process(input(waiting, plan, { maxBatches: 1, maxMs: 60_000, globalLimit: 1 }));
  assert.equal(throttled.status, 'THROTTLED');
  assert.equal(conversions, 0);
  const [run] = await sql<{ status: string; lease_owner: string | null }>('SELECT status, lease_owner FROM knowledge_processing_runs WHERE document_id = $1', [waiting.documentId]);
  assert.equal(run!.lease_owner, null, 'lease liberado para a continuação');
  assert.ok((await batchesOf(waiting.documentId)).every((b) => b.status === 'PENDING' && b.attempts === 0));

  release();
  assert.equal((await busyRun).status, 'CONTINUE');
  const resumed = await new KnowledgeBatchProcessingService({
    repository: repo, featureEnabled: true, storage: memoryStorage(),
    client: { async convert(i: any) { return okConversion(i.pageStart, i.pageEnd) as never; } },
  }).process(input(waiting, plan, { maxBatches: 5, maxMs: 60_000, globalLimit: 1 }));
  assert.equal(resumed.status, 'READY_TO_PUBLISH');
});

test('falta de memória: o lote é dividido no banco e as metades concluem; páginas cobertas sem buracos', { skip }, async () => {
  const { KnowledgeBatchProcessingService } = await import('../knowledge-batch-processing.service.js');
  const { KnowledgeProcessingRepository } = await import('../../../repositories/knowledge-processing.repository.js');
  const { KnowledgeBatchClientError } = await import('../doc-chunker/knowledge-batch.client.js');
  const doc = await newLargeDocument();
  const plan = plan10(10);
  const service = new KnowledgeBatchProcessingService({
    repository: new KnowledgeProcessingRepository(), featureEnabled: true, storage: memoryStorage(),
    client: { async convert(i: any) {
      if (i.pageEnd - i.pageStart + 1 > 5) throw new KnowledgeBatchClientError('BATCH_OUT_OF_MEMORY', 'sem memória', 502);
      return okConversion(i.pageStart, i.pageEnd) as never;
    } },
  });
  let result = await service.process(input(doc, plan, { maxBatches: 5, maxMs: 60_000, globalLimit: 2 }));
  for (let i = 0; i < 4 && result.status !== 'READY_TO_PUBLISH'; i += 1) result = await service.process(input(doc, plan, { maxBatches: 5, maxMs: 60_000, globalLimit: 2 }));
  assert.equal(result.status, 'READY_TO_PUBLISH');
  const batches = await batchesOf(doc.documentId);
  assert.deepEqual(batches.map((b) => [b.page_start, b.page_end, b.status]), [[1, 5, 'COMPLETED'], [6, 10, 'COMPLETED']]);

  const { listDocumentsForMonitor } = await import('../../../repositories/content-review.repository.js');
  const [{ user_id: userId }] = await sql<{ user_id: string }>('SELECT user_id FROM teachers WHERE id = $1', [doc.teacherId]) as [{ user_id: string }];
  const [listed] = await listDocumentsForMonitor(userId, doc.monitorId) as any[];
  assert.equal(listed.id, doc.documentId);
  assert.equal(listed.completedPages, 10, 'lista do professor soma as metades concluídas');
  assert.equal(listed.totalPages, 10);
  assert.ok(!('knowledgeProcessingRuns' in listed));
});

test.after(async () => {
  if (skip) return;
  const { prisma } = await import('../../../lib/prisma.js');
  await prisma.$disconnect();
});
