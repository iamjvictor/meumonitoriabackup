/** Adendo R-A (CA): Postgres real. Requer FENCE_TEST_DATABASE_URL == DATABASE_URL (banco descartável). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';

const url = process.env.FENCE_TEST_DATABASE_URL;
const skip = !(url && process.env.DATABASE_URL === url) && 'defina FENCE_TEST_DATABASE_URL igual a DATABASE_URL (banco descartável)';

async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try { await client.query('SET session_replication_role = replica'); return (await client.query(query, params)).rows as T[]; } finally { await client.end(); }
}
async function doc(status: string, opts: { ageMin: number; tokenAgeMin?: number; jobAgeMin?: number; jobStatus?: string }) {
  const id = randomUUID();
  await sql(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at, processing_token, processing_token_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, $5, now() - make_interval(mins => $6), $7, CASE WHEN $8::int IS NULL THEN NULL ELSE now() - make_interval(mins => $8::int) END)`,
    [id, randomUUID(), randomUUID(), randomUUID(), status, opts.ageMin, opts.tokenAgeMin === undefined ? null : 'tok', opts.tokenAgeMin ?? null]);
  if (opts.jobAgeMin !== undefined) {
    await sql(`INSERT INTO document_processing_jobs (id, document_id, operation, processing_version, status, idempotency_key, updated_at)
      VALUES ($1, $2, 'EXTRACT_TEXT', 1, $3, $4, now() - make_interval(mins => $5))`, [randomUUID(), id, opts.jobStatus ?? 'PROCESSING', `${id}:EXTRACT_TEXT`, opts.jobAgeMin]);
  }
  return id;
}
const statusOf = async (id: string) => (await sql<{ status: string; error_message: string | null; processing_token: string | null }>('SELECT status, error_message, processing_token FROM monitor_documents WHERE id = $1', [id]))[0]!;

test('reconciliador: presos viram FAILED com mensagem; ativos e concluídos não são tocados; 2x = efeito único', { skip }, async () => {
  const { reconcileStaleDocuments, RECONCILED_DOCUMENT_ERROR } = await import('../document-reconciler.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const STALE = 180 * 60_000;
  const abortedLastAttempt = await doc('PROCESSING', { ageMin: 300, tokenAgeMin: 290, jobAgeMin: 290 });   // abort/FenceLost na última tentativa
  const exhaustedQueued = await doc('QUEUED', { ageMin: 400 });                                            // Cloud Tasks esgotou sem processar
  const parserDied = await doc('PROCESSING', { ageMin: 250, jobAgeMin: 240 });                              // job do parser morreu
  const activeOwner = await doc('PROCESSING', { ageMin: 300, tokenAgeMin: 5 });                             // dono com lease válido
  const activeJob = await doc('PROCESSING', { ageMin: 300, jobAgeMin: 2 });                                 // etapa em andamento
  const recent = await doc('QUEUED', { ageMin: 10 });
  const ready = await doc('READY', { ageMin: 999 });

  const scope = [abortedLastAttempt, exhaustedQueued, parserDied, activeOwner, activeJob, recent, ready];
  const first = await reconcileStaleDocuments(prisma, { staleMs: STALE, documentIds: scope });
  for (const id of [abortedLastAttempt, exhaustedQueued, parserDied]) {
    assert.ok(first.documents.includes(id));
    assert.deepEqual(await statusOf(id), { status: 'FAILED', error_message: RECONCILED_DOCUMENT_ERROR, processing_token: null });
  }
  for (const id of [activeOwner, activeJob, recent, ready]) assert.ok(!first.documents.includes(id));
  assert.equal((await statusOf(activeOwner)).status, 'PROCESSING');
  assert.equal((await statusOf(activeOwner)).processing_token, 'tok');
  assert.equal((await statusOf(ready)).status, 'READY');
  const jobs = await sql<{ status: string }>('SELECT status FROM document_processing_jobs WHERE document_id = ANY($1::uuid[])', [[abortedLastAttempt, parserDied]]);
  assert.deepEqual(jobs.map((j) => j.status), ['FAILED', 'FAILED']);

  const second = await reconcileStaleDocuments(prisma, { staleMs: STALE, documentIds: scope });
  assert.deepEqual(second.documents, []);
});

test('reconciliador: execuções concorrentes não duplicam (SKIP LOCKED + condição de status)', { skip }, async () => {
  const { reconcileStaleDocuments } = await import('../document-reconciler.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const ids: string[] = await Promise.all([1, 2, 3].map(() => doc('QUEUED', { ageMin: 500 })));
  const [a, b] = await Promise.all([reconcileStaleDocuments(prisma, { staleMs: 180 * 60_000, documentIds: ids }), reconcileStaleDocuments(prisma, { staleMs: 180 * 60_000, documentIds: ids })]);
  const mine = [...a.documents, ...b.documents].filter((id: string) => ids.includes(id));
  assert.equal(mine.length, 3);
  assert.equal(new Set(mine).size, 3);
});

test('rota /internal/tasks/reconcile-documents: auth OIDC e resposta', { skip }, async () => {
  const { internalTaskRoutes } = await import('../internal-task-routes.js');
  const { InMemoryProcessedTaskStore } = await import('../processed-tasks.js');
  const { signFakeOidcToken, verifyFakeOidcToken } = await import('./helpers/fake-oidc.js');
  const SA = 'invoker@x.iam.gserviceaccount.com'; const BASE = 'https://api.example.test';
  let calls = 0;
  const app = Fastify();
  await app.register(internalTaskRoutes, { handlers: {}, invokerServiceAccount: SA, baseUrl: BASE, store: new InMemoryProcessedTaskStore(), verify: verifyFakeOidcToken as never, reconcileDocuments: async () => { calls += 1; return { documents: ['d1'], jobs: 2 }; } });
  const url2 = '/internal/tasks/reconcile-documents';
  assert.equal((await app.inject({ method: 'POST', url: url2 })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: url2, headers: { authorization: `Bearer ${signFakeOidcToken({ email: 'outro@x', aud: `${BASE}${url2}` })}` } })).statusCode, 403);
  const ok = await app.inject({ method: 'POST', url: url2, headers: { authorization: `Bearer ${signFakeOidcToken({ email: SA, aud: `${BASE}${url2}` })}` } });
  assert.equal(ok.statusCode, 200); assert.deepEqual(ok.json(), { status: 'ok', reconciled: 1, jobs: 2 });
  assert.equal(calls, 1);
  await app.close();
});

test('documentStaleMsFromEnv: padrão 180 min e validação', async () => {
  const { documentStaleMsFromEnv, minimumDocumentStaleMinutes, DEFAULT_DOCUMENT_STALE_MINUTES } = await import('../document-reconciler.js');
  // Paridade com a política única de tentativas: o padrão nunca pode ser menor que a janela total de retentativa.
  assert.ok(DEFAULT_DOCUMENT_STALE_MINUTES >= minimumDocumentStaleMinutes(), `padrão ${DEFAULT_DOCUMENT_STALE_MINUTES} < piso ${minimumDocumentStaleMinutes()}`);
  assert.equal(documentStaleMsFromEnv({}), 180 * 60_000);
  assert.equal(documentStaleMsFromEnv({ DOCUMENT_RECONCILE_STALE_MINUTES: '240' }), 240 * 60_000);
  assert.throws(() => documentStaleMsFromEnv({ DOCUMENT_RECONCILE_STALE_MINUTES: '5' }));
  assert.throws(() => documentStaleMsFromEnv({ DOCUMENT_RECONCILE_STALE_MINUTES: String(minimumDocumentStaleMinutes() - 1) }));
});
