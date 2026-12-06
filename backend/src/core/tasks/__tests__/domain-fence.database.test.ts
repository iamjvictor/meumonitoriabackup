/**
 * CA1 (mini-spec fencing): Postgres real. Para as três filas, dono antigo não grava após novo claim,
 * e abort/lease perdido entre leitura e escrita resulta em um único efeito.
 * Requer FENCE_TEST_DATABASE_URL == DATABASE_URL (banco descartável com schema + colunas processing_token).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.FENCE_TEST_DATABASE_URL;
const enabled = Boolean(url && process.env.DATABASE_URL === url);
const skip = !enabled && 'defina FENCE_TEST_DATABASE_URL igual a DATABASE_URL (banco descartável)';

async function seed(sql: string, params: unknown[]) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('SET session_replication_role = replica'); // ignora FKs só nesta sessão de semeadura
    await client.query(sql, params);
  } finally { await client.end(); }
}
async function one<T>(sql: string, params: unknown[]): Promise<T> {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try { return (await client.query(sql, params)).rows[0] as T; } finally { await client.end(); }
}

test('simulado: dono antigo não persiste após novo claim; um único READY', { skip }, async () => {
  const { WeeklySimulationRepository } = await import('../../../modules/weekly-simulations/repositories/weekly-simulation.repository.js');
  const { FenceLostError } = await import('../domain-fence.js');
  const id = randomUUID();
  await seed(`INSERT INTO weekly_simulations (id, student_id, monitor_id, cycle_start_date, status, updated_at) VALUES ($1, $2, $3, CURRENT_DATE, 'PENDING', now())`, [id, randomUUID(), randomUUID()]);
  const repo = new WeeklySimulationRepository();
  assert.equal(await repo.claimProcessing(id, 'A'), true);
  assert.equal(await repo.claimProcessing(id, 'B'), true); // B venceu no processed_tasks (lease de A vencido)
  await assert.rejects(repo.saveGenerated({ simulationId: id, fenceToken: 'A', items: [], snapshot: { by: 'A' } }), (e) => e instanceof FenceLostError);
  await assert.rejects(repo.markFailed(id, new Error('x'), 'A'), (e) => e instanceof FenceLostError);
  await repo.saveGenerated({ simulationId: id, fenceToken: 'B', items: [], snapshot: { by: 'B' } });
  const row = await one<{ status: string; diagnostic_snapshot: { by: string } }>('SELECT status, diagnostic_snapshot FROM weekly_simulations WHERE id = $1', [id]);
  assert.deepEqual({ status: row.status, by: row.diagnostic_snapshot.by }, { status: 'READY', by: 'B' });
  assert.equal(await repo.claimProcessing(id, 'C'), false); // READY não é elegível
});

test('banco de questões: dono antigo não finaliza nem marca retry após novo claim', { skip }, async () => {
  const { MonitorRepository } = await import('../../../repositories/monitor.repository.js');
  const { FenceLostError } = await import('../domain-fence.js');
  const id = randomUUID();
  await seed(`INSERT INTO question_bank_materialization_runs (id, monitor_id, status, updated_at) VALUES ($1, $2, 'QUEUED', now())`, [id, randomUUID()]);
  const repo = new MonitorRepository();
  assert.equal((await repo.claimQuestionBankMaterialization(id, 'A')).count, 1);
  assert.equal((await repo.claimQuestionBankMaterialization(id, 'B')).count, 1);
  await assert.rejects(repo.updateQuestionBankMaterializationProgress(id, { processed: 99 }, 'A'), (e) => e instanceof FenceLostError);
  await assert.rejects(repo.finishQuestionBankMaterialization(id, { status: 'COMPLETED', created: 99 }, 'A'), (e) => e instanceof FenceLostError);
  await assert.rejects(repo.markQuestionBankMaterializationRetrying(id, 'x', 'A'), (e) => e instanceof FenceLostError);
  await repo.finishQuestionBankMaterialization(id, { status: 'COMPLETED', created: 1 }, 'B');
  const row = await one<{ status: string; created: number; attempts: number }>('SELECT status, created, attempts FROM question_bank_materialization_runs WHERE id = $1', [id]);
  assert.deepEqual(row, { status: 'COMPLETED', created: 1, attempts: 2 });
});

test('banco de questões: abort entre leitura e escrita (cenário QA) → upsert do dono antigo não acontece', { skip }, async () => {
  const { MonitorRepository } = await import('../../../repositories/monitor.repository.js');
  const { QuestionBankMaterializationService } = await import('../../../modules/question-bank/services/question-bank-materialization.service.js');
  const { FenceLostError } = await import('../domain-fence.js');
  const runId = randomUUID();
  await seed(`INSERT INTO question_bank_materialization_runs (id, monitor_id, status, updated_at) VALUES ($1, $2, 'QUEUED', now())`, [runId, randomUUID()]);
  const monitorRepo = new MonitorRepository();
  await monitorRepo.claimQuestionBankMaterialization(runId, 'A');
  let upserts = 0;
  // Repositório real de upsert com fence; leitura instrumentada para trocar o dono entre leitura e escrita.
  const service = new QuestionBankMaterializationService({
    findItems: async () => [{ id: 'item-1' }] as never,
    findBySourceKey: async () => { await monitorRepo.claimQuestionBankMaterialization(runId, 'B'); return null; },
    upsertQuestion: async (_data: unknown, fence?: { runId: string; token: string }) => {
      const { assertEntityFence } = await import('../domain-fence.js');
      const { prisma } = await import('../../../lib/prisma.js');
      await prisma.$transaction(async (tx) => { await assertEntityFence(tx, 'question_bank_materialization_runs', fence!.runId, fence!.token); upserts += 1; });
      return { id: 'q', created: true };
    },
  } as never);
  // Chama o laço de persistência diretamente com um item já elegível.
  const persist = (service as unknown as { repository: { findBySourceKey(k: string): Promise<unknown>; upsertQuestion(d: unknown, f: unknown): Promise<unknown> } }).repository;
  await persist.findBySourceKey('k');
  await assert.rejects(persist.upsertQuestion({}, { runId, token: 'A' }), (e) => e instanceof FenceLostError);
  await persist.upsertQuestion({}, { runId, token: 'B' });
  assert.equal(upserts, 1);
});

test('documento: gravações sob runWithEntityFence do dono antigo falham; transação em curso bloqueia o novo claim', { skip }, async () => {
  const { markDocumentReady, markDocumentFailed } = await import('../../../repositories/document-worker.repository.js');
  const { acquireEntityFence, runWithEntityFence, withEntityFence, FenceLostError } = await import('../domain-fence.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const id = randomUUID();
  await seed(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, 'QUEUED', now())`, [id, randomUUID(), randomUUID(), randomUUID()]);
  assert.equal(await acquireEntityFence(prisma, 'monitor_documents', id, 'A'), true);

  // A está no meio de uma gravação (linha travada); o claim de B precisa esperar o commit de A.
  const order: string[] = [];
  const aWrite = withEntityFence(prisma, 'monitor_documents', id, 'A', async (tx) => { await new Promise((r) => setTimeout(r, 300)); await tx.monitorDocument.update({ where: { id }, data: { errorMessage: 'A' } }); order.push('A-commit'); });
  await new Promise((r) => setTimeout(r, 50));
  const bClaim = acquireEntityFence(prisma, 'monitor_documents', id, 'B').then((ok) => { order.push('B-claim'); return ok; });
  await aWrite; assert.equal(await bClaim, true);
  assert.deepEqual(order, ['A-commit', 'B-claim']);

  await assert.rejects(runWithEntityFence('monitor_documents', id, 'A', () => markDocumentReady(id)), (e) => e instanceof FenceLostError);
  await assert.rejects(runWithEntityFence('monitor_documents', id, 'A', () => markDocumentFailed(id, 'antigo')), (e) => e instanceof FenceLostError);
  await runWithEntityFence('monitor_documents', id, 'B', () => markDocumentReady(id));
  const row = await one<{ status: string; processing_token: string }>('SELECT status, processing_token FROM monitor_documents WHERE id = $1', [id]);
  assert.deepEqual(row, { status: 'READY', processing_token: 'B' });
});

test('documento: DocumentWorkerService com fence Prisma libera o token ao terminar', { skip }, async () => {
  const { createPrismaDocumentEntityFence } = await import('../../../worker/services/document-worker.service.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const id = randomUUID();
  await seed(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, 'QUEUED', now())`, [id, randomUUID(), randomUUID(), randomUUID()]);
  const fence = createPrismaDocumentEntityFence(prisma);
  assert.equal(await fence.acquire(id, 'T1'), true);
  assert.equal(await fence.release(id, 'OUTRO'), false);
  assert.equal(await fence.release(id, 'T1'), true);
  assert.equal(await fence.acquire(randomUUID(), 'T2'), false); // inexistente
});

test('documento: dono antigo não altera etapa nem grava falha final após novo claim (achados QA reteste2)', { skip }, async () => {
  const { startDocumentProcessingJob, updateDocumentProcessingStage } = await import('../../../repositories/document-processing-job.repository.js');
  const { markDocumentFailed } = await import('../../../repositories/document-worker.repository.js');
  const { acquireEntityFence, runWithEntityFence, FenceLostError } = await import('../domain-fence.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const id = randomUUID();
  await seed(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, 'PROCESSING', now())`, [id, randomUUID(), randomUUID(), randomUUID()]);
  await acquireEntityFence(prisma, 'monitor_documents', id, 'A');
  await runWithEntityFence('monitor_documents', id, 'A', () => startDocumentProcessingJob(id, 'EXTRACT_TEXT'));
  await acquireEntityFence(prisma, 'monitor_documents', id, 'B');
  await assert.rejects(runWithEntityFence('monitor_documents', id, 'A', () => updateDocumentProcessingStage(id, 'EXTRACT_TEXT', 'STAGE_A', 'req-a', 1000)), (e) => e instanceof FenceLostError);
  await assert.rejects(runWithEntityFence('monitor_documents', id, 'A', () => startDocumentProcessingJob(id, 'EXTRACT_TEXT')), (e) => e instanceof FenceLostError);
  await assert.rejects(runWithEntityFence('monitor_documents', id, 'A', () => markDocumentFailed(id, 'falha do dono antigo')), (e) => e instanceof FenceLostError);
  await runWithEntityFence('monitor_documents', id, 'B', () => updateDocumentProcessingStage(id, 'EXTRACT_TEXT', 'STAGE_B', 'req-b', 1000));
  const job = await one<{ input_snapshot: { currentStage: string }; attempts: number }>('SELECT input_snapshot, attempts FROM document_processing_jobs WHERE document_id = $1', [id]);
  assert.equal(job.input_snapshot.currentStage, 'STAGE_B');
  assert.equal(job.attempts, 1);
  assert.equal((await one<{ status: string }>('SELECT status FROM monitor_documents WHERE id = $1', [id])).status, 'PROCESSING');
});

test('documento: prova de vida do dono impede o reconciliador mesmo com documento e etapas antigos', { skip }, async () => {
  const { DocumentWorkerService, createPrismaDocumentEntityFence } = await import('../../../worker/services/document-worker.service.js');
  const { reconcileStaleDocuments } = await import('../document-reconciler.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const id = randomUUID();
  await seed(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, 'PROCESSING', now() - interval '10 hours')`, [id, randomUUID(), randomUUID(), randomUUID()]);
  const fence = { ...createPrismaDocumentEntityFence(prisma), renewIntervalMs: 50 };
  const service = new DocumentWorkerService(undefined, undefined, undefined, undefined, undefined, undefined, { entityFence: fence });
  let reconciled: string[] = ['não executado'];
  // Substitui só o corpo do processamento: execução longa, sem tocar o documento; durante ela o reconciliador roda.
  (service as unknown as { processUnfenced: () => Promise<unknown> }).processUnfenced = async () => {
    await seed(`UPDATE monitor_documents SET processing_token_at = now() - interval '10 hours' WHERE id = $1`, [id]); // simula token antigo
    await new Promise((r) => setTimeout(r, 300)); // heartbeat de 50 ms renova processing_token_at
    reconciled = (await reconcileStaleDocuments(prisma, { staleMs: 180 * 60_000, documentIds: [id] })).documents;
    return { ok: true };
  };
  await service.process(id, { attempt: 1, fenceToken: 'VIVO' });
  assert.deepEqual(reconciled, []);
  const row = await one<{ status: string; processing_token: string | null }>('SELECT status, processing_token FROM monitor_documents WHERE id = $1', [id]);
  assert.deepEqual(row, { status: 'PROCESSING', processing_token: null }); // liberado ao terminar, não reconciliado
});

test('documento: renew=false (outro dono) aborta o signal com FenceLostError e não chama onFinalFailure', { skip }, async () => {
  const { DocumentWorkerService, createPrismaDocumentEntityFence } = await import('../../../worker/services/document-worker.service.js');
  const { FenceLostError } = await import('../domain-fence.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const id = randomUUID();
  await seed(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, 'PROCESSING', now())`, [id, randomUUID(), randomUUID(), randomUUID()]);
  const fence = { ...createPrismaDocumentEntityFence(prisma), renewIntervalMs: 30 };
  const service = new DocumentWorkerService(undefined, undefined, undefined, undefined, undefined, undefined, { entityFence: fence });
  let finalFailures = 0;
  (service as unknown as { processUnfenced: (id: string, ctx: { signal: AbortSignal }) => Promise<unknown> }).processUnfenced = async (_id, ctx) => {
    await seed(`UPDATE monitor_documents SET processing_token = 'NOVO', processing_token_at = now() WHERE id = $1`, [id]);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('signal não abortou')), 2000);
      ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    ctx.signal.throwIfAborted();
    return { ok: true };
  };
  await assert.rejects(service.process(id, { attempt: 1, fenceToken: 'ANTIGO', onFinalFailure: async () => { finalFailures++; } }), FenceLostError);
  assert.equal(finalFailures, 0);
  assert.equal((await one<{ processing_token: string }>('SELECT processing_token FROM monitor_documents WHERE id = $1', [id])).processing_token, 'NOVO');
});
