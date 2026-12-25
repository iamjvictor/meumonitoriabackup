import assert from 'node:assert/strict';
import test from 'node:test';
import { KnowledgeProcessingRepository } from '../knowledge-processing.repository.js';

const input = {
  documentId: 'doc', teacherId: 'prof', monitorId: 'mon', contentHash: 'a'.repeat(64), configurationHash: 'b'.repeat(64),
  parserVersion: 'v1', profile: {}, pageCount: 354, batchSize: 10, pageBudgetSeconds: 14_400,
};

test('livro com muitos lotes: planejamento em uma gravação, com prazo de transação próprio', async () => {
  const created: Array<{ runId: string; pageStart: number; pageEnd: number; batchKey: string }>[] = [];
  let options: { timeout?: number } | undefined;
  const tx = {
    $queryRaw: async () => [],
    knowledgeProcessingRun: { findFirst: async () => null, create: async () => ({ id: 'run' }), findUniqueOrThrow: async () => ({ id: 'run', batches: created.flat() }) },
    // Sem upsert/create: gravar lote a lote quebra o teste.
    knowledgeProcessingBatch: { findMany: async () => [], createMany: async ({ data }: { data: (typeof created)[number] }) => { created.push(data); return { count: data.length }; } },
  };
  const db = { $transaction: async (run: (t: typeof tx) => unknown, opts?: { timeout?: number }) => { options = opts; return run(tx); } };
  await new KnowledgeProcessingRepository(db as never).createOrResumeRun(input as never);
  assert.equal(created.length, 1);
  const batches = created[0]!;
  assert.equal(batches.length, 36);
  assert.deepEqual([batches[0]!.pageStart, batches[0]!.pageEnd, batches[35]!.pageStart, batches[35]!.pageEnd], [1, 10, 351, 354]);
  assert.equal(new Set(batches.map((batch) => batch.batchKey)).size, 36);
  assert.ok(batches.every((batch) => batch.runId === 'run'));
  assert.ok((options?.timeout ?? 0) >= 30_000);
});
