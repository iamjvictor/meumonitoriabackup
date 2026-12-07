/** Postgres real (descartável): FENCE_TEST_DATABASE_URL == DATABASE_URL. Rota /internal/tasks/document ponta a ponta com o handler real. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import { signFakeOidcToken, verifyFakeOidcToken } from './helpers/fake-oidc.js';

const url = process.env.FENCE_TEST_DATABASE_URL;
const skip = !(url && process.env.DATABASE_URL === url) && 'defina FENCE_TEST_DATABASE_URL igual a DATABASE_URL (banco descartável)';
const SA = 'tasks-invoker@assitente-de-ia.iam.gserviceaccount.com';
const BASE = 'https://api.example.test';

async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try { await client.query('SET session_replication_role = replica'); return (await client.query(query, params)).rows as T[]; } finally { await client.end(); }
}
async function newDoc(reprocessCount = 2) {
  const id = randomUUID();
  await sql(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, reprocess_count, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'invalido.pdf', 'p/invalido.pdf', 'application/pdf', 10, 'PROCESSING', $5, now())`, [id, randomUUID(), randomUUID(), randomUUID(), reprocessCount]);
  return id;
}
const rowOf = async (id: string) => (await sql<{ status: string; error_message: string | null; reprocess_count: number }>('SELECT status, error_message, reprocess_count FROM monitor_documents WHERE id = $1', [id]))[0]!;

async function build(process: (id: string) => Promise<unknown>) {
  const [{ internalTaskRoutes }, { PrismaProcessedTaskStore }, { createDocumentHandler }, { markDocumentFailed }, { prisma }] = await Promise.all([
    import('../internal-task-routes.js'), import('../processed-tasks.js'), import('../handlers/handlers.js'),
    import('../../../repositories/document-worker.repository.js'), import('../../../lib/prisma.js'),
  ]);
  const app = Fastify();
  await app.register(internalTaskRoutes, {
    handlers: { 'monitor-documents': createDocumentHandler({ process }, markDocumentFailed) },
    invokerServiceAccount: SA, baseUrl: BASE, store: new PrismaProcessedTaskStore(prisma as never), verify: verifyFakeOidcToken as never,
    maxAttempts: { 'monitor-documents': 5 } as never,
  });
  const send = (documentId: string, taskName: string, retry: number) => app.inject({
    method: 'POST', url: '/internal/tasks/document',
    headers: { authorization: `Bearer ${signFakeOidcToken({ email: SA, aud: `${BASE}/internal/tasks/document` })}`, 'x-cloudtasks-taskname': taskName, 'x-cloudtasks-taskretrycount': String(retry) },
    payload: { documentId } as never,
  });
  return { app, send };
}

test('PDF inválido (permanente): 2xx + FAILED na 1ª tentativa, sem nova execução, reprocess_count intacto', { skip }, async () => {
  const { DocChunkerClientError } = await import('../../../worker/services/doc-chunker/doc-chunker.client.js');
  let runs = 0;
  const { app, send } = await build(async () => { runs += 1; throw new DocChunkerClientError('INVALID_PDF', 'O Doc-chunker recusou a solicitação.', 400); });
  const id = await newDoc(2);
  const first = await send(id, `t-${id}`, 0);
  assert.equal(first.statusCode, 200); assert.equal(first.json().status, 'discarded');
  const row = await rowOf(id);
  assert.equal(row.status, 'FAILED'); assert.ok(row.error_message); assert.equal(row.reprocess_count, 2);
  const redelivery = await send(id, `t-${id}`, 1);
  assert.equal(redelivery.statusCode, 200);
  assert.equal(runs, 1);
  assert.equal((await rowOf(id)).reprocess_count, 2);
  await app.close();
});

test('erro de banco (transitório): 5xx, documento não é marcado FAILED fora da última tentativa e retentativa roda', { skip }, async () => {
  let runs = 0;
  const { app, send } = await build(async () => { runs += 1; if (runs === 1) throw Object.assign(new Error("Can't reach database server"), { code: 'P1001' }); });
  const id = await newDoc(1);
  const first = await send(id, `t-${id}`, 0);
  assert.equal(first.statusCode, 500); assert.equal(first.json().status, 'retry');
  const row = await rowOf(id);
  assert.equal(row.status, 'PROCESSING'); assert.equal(row.reprocess_count, 1);
  assert.equal((await send(id, `t-${id}`, 1)).statusCode, 200);
  assert.equal(runs, 2);
  assert.equal((await rowOf(id)).reprocess_count, 1);
  await app.close();
});
