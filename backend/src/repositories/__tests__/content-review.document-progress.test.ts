import assert from 'node:assert/strict';
import test from 'node:test';

process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL ??= 'https://example.supabase.co';
process.env.SUPABASE_PUBLISHABLE_KEY ??= 'test-publishable-key';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-service-role-key';
process.env.DATABASE_URL ??= 'postgresql://postgres:password@localhost:5432/test';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.OPENROUTER_EMBEDDING_MODEL ??= 'openrouter/test-embedding';
process.env.OPENROUTER_QUESTION_MODEL ??= 'openrouter/test-chat';
process.env.ASAAS_CREDENTIAL_ENCRYPTION_KEY ??= 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
process.env.ASAAS_WEBHOOK_URL ??= 'http://localhost:3000/api/webhooks/asaas';

test('knowledgePageProgress soma faixas concluídas da execução mais recente', async () => {
  const { knowledgePageProgress } = await import('../content-review.repository.js');
  assert.deepEqual(knowledgePageProgress(undefined), { completedPages: null, totalPages: null });
  assert.deepEqual(knowledgePageProgress({ pageCount: 0, batches: [] }), { completedPages: null, totalPages: null });
  assert.deepEqual(knowledgePageProgress({ pageCount: 360, batches: [] }), { completedPages: 0, totalPages: 360 });
  // Lote dividido (1-5 e 6-10 no lugar de 1-10) conta as mesmas 10 páginas.
  assert.deepEqual(knowledgePageProgress({ pageCount: 360, batches: [{ pageStart: 1, pageEnd: 5 }, { pageStart: 6, pageEnd: 10 }, { pageStart: 11, pageEnd: 20 }] }), { completedPages: 20, totalPages: 360 });
  assert.deepEqual(knowledgePageProgress({ pageCount: 3, batches: [{ pageStart: 1, pageEnd: 10 }] }), { completedPages: 3, totalPages: 3 });
});

test('lista de documentos expõe completedPages/totalPages sem vazar as execuções', { concurrency: false }, async () => {
  const { prisma } = await import('../../lib/prisma.js');
  const { listDocumentsForMonitor } = await import('../content-review.repository.js');
  const originals = { teacher: prisma.teacher.findUnique, documents: prisma.monitorDocument.findMany };
  let query: any;
  (prisma.teacher as any).findUnique = async () => ({ id: 'teacher-1' });
  (prisma.monitorDocument as any).findMany = async (args: any) => {
    query = args;
    return [
      { id: 'book', status: 'PROCESSING', errorMessage: null, reprocessCount: 0, knowledgeProcessingRuns: [{ pageCount: 360, batches: [{ pageStart: 1, pageEnd: 10 }, { pageStart: 11, pageEnd: 20 }] }] },
      { id: 'small', status: 'READY', errorMessage: null, reprocessCount: 0, knowledgeProcessingRuns: [] },
    ];
  };
  try {
    const list = await listDocumentsForMonitor('user-1', 'monitor-1') as any[];
    assert.equal(query.include.knowledgeProcessingRuns.take, 1);
    assert.deepEqual(query.include.knowledgeProcessingRuns.orderBy, { createdAt: 'desc' });
    assert.deepEqual(query.include.knowledgeProcessingRuns.select.batches.where, { status: 'COMPLETED' });
    assert.equal(list[0].completedPages, 20);
    assert.equal(list[0].totalPages, 360);
    assert.equal(list[1].completedPages, null);
    assert.equal(list[1].totalPages, null);
    assert.ok(!('knowledgeProcessingRuns' in list[0]));
  } finally {
    (prisma.teacher as any).findUnique = originals.teacher;
    (prisma.monitorDocument as any).findMany = originals.documents;
  }
});
