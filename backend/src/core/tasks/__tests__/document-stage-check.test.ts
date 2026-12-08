import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import { DocumentProcessingStageWatchdog, startDocumentStageWatchdogPolling } from '../../../worker/services/document-processing-stage-watchdog.service.js';
import { createDocumentStageCheckHandler, scheduleDocumentStageCheck, stageCheckIdempotencyKey } from '../../../worker/services/document-stage-check.service.js';
import { resolveWorkerHealthResponse, workerHeartbeatRequired } from '../../../health/worker-health.js';
import { internalTaskRoutes } from '../internal-task-routes.js';
import { InMemoryProcessedTaskStore } from '../processed-tasks.js';
import { setTaskQueueForTests, type TaskQueue } from '../index.js';
import { signFakeOidcToken, verifyFakeOidcToken } from './helpers/fake-oidc.js';

const CLOUD = { TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK: 'cloudtasks' } as NodeJS.ProcessEnv;
const SA = 'tasks-invoker@assitente-de-ia.iam.gserviceaccount.com';
const BASE = 'https://api.example.test';

function recordingQueue() {
  const calls: Array<{ queue: string; payload: unknown; opts: { idempotencyKey: string; delaySeconds?: number } }> = [];
  const queue: TaskQueue = { async enqueue(q, payload, opts) { calls.push({ queue: q, payload, opts }); } };
  return { calls, queue };
}

test('R1: agenda document-stage-check com delay = timeout + grace e chave job+tentativa+etapa; legado não cria tarefa', async () => {
  const { calls, queue } = recordingQueue();
  const input = { jobId: 'job-1', documentId: 'doc-1', attempts: 2, stage: 'DOC_CHUNKER_HTTP', timeoutMs: 120_000, stageStartedAt: '2026-12-06T10:00:00.000Z' };
  assert.equal(await scheduleDocumentStageCheck(input, { queue, env: CLOUD }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.queue, 'document-stage-check');
  assert.equal(calls[0]!.opts.delaySeconds, 150);
  assert.equal(calls[0]!.opts.idempotencyKey, 'job-1:2:DOC_CHUNKER_HTTP');
  assert.equal(stageCheckIdempotencyKey(input), 'job-1:2:DOC_CHUNKER_HTTP');
  assert.deepEqual(calls[0]!.payload, { jobId: 'job-1', documentId: 'doc-1', attempts: 2, stage: 'DOC_CHUNKER_HTTP', stageStartedAt: input.stageStartedAt });
  assert.equal(await scheduleDocumentStageCheck(input, { queue, env: {} }), false);
  assert.equal(await scheduleDocumentStageCheck(input, { queue, env: { TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK: 'bullmq' } }), false);
  assert.equal(calls.length, 1, 'modo legado não enfileira');
  const failing: TaskQueue = { async enqueue() { throw new Error('fila indisponível'); } };
  assert.equal(await scheduleDocumentStageCheck(input, { queue: failing, env: CLOUD }), false, 'falha ao enfileirar não derruba o processamento');
});

test('R3: com cloudtasks nenhum setInterval do watchdog é registrado; no padrão o comportamento atual se mantém', () => {
  let registered = 0;
  const fakeTimer = ((fn: () => void, ms: number) => { registered += 1; assert.equal(ms, 30_000); void fn; return 1 as never; }) as unknown as typeof setInterval;
  const watchdog = { scan: async () => undefined };
  assert.equal(startDocumentStageWatchdogPolling(watchdog, CLOUD, fakeTimer), null);
  assert.equal(registered, 0);
  assert.notEqual(startDocumentStageWatchdogPolling(watchdog, {}, fakeTimer), null);
  assert.notEqual(startDocumentStageWatchdogPolling(watchdog, { TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK: 'bullmq' }, fakeTimer), null);
  assert.equal(registered, 2);
});

test('R4: /health/worker sob demanda não depende do heartbeat; padrão mantém 200/503', async () => {
  const empty = { get: async () => null }; const alive = { get: async () => 'ts' }; const broken = { get: async () => { throw new Error('redis down'); } };
  assert.equal(workerHeartbeatRequired({}), true);
  assert.equal(workerHeartbeatRequired({ WORKER_HEARTBEAT_REQUIRED: 'false' }), false);
  assert.deepEqual(await resolveWorkerHealthResponse(broken, 'production', { WORKER_HEARTBEAT_REQUIRED: 'false' }), { statusCode: 200, body: { status: 'ok', worker: 'on-demand' } });
  assert.deepEqual(await resolveWorkerHealthResponse(empty, 'production', { WORKER_HEARTBEAT_REQUIRED: 'false' }), { statusCode: 200, body: { status: 'ok', worker: 'on-demand' } });
  assert.deepEqual(await resolveWorkerHealthResponse(empty, 'production', {}), { statusCode: 503, body: { status: 'unavailable', worker: 'not_ready' } });
  assert.deepEqual(await resolveWorkerHealthResponse(alive, 'production', {}), { statusCode: 200, body: { status: 'ok', worker: 'ready' } });
  assert.deepEqual(await resolveWorkerHealthResponse(broken, 'production', {}), { statusCode: 503, body: { status: 'unavailable', worker: 'health_check_failed' } });
});

test('R2: rota interna valida o payload e autentica via OIDC; entrega duplicada é deduplicada', async () => {
  const seen: unknown[] = [];
  const app = Fastify();
  await app.register(internalTaskRoutes, { handlers: { 'document-stage-check': async (payload) => { seen.push(payload); return { outcome: 'stalled' }; } }, invokerServiceAccount: SA, baseUrl: BASE, store: new InMemoryProcessedTaskStore(), verify: verifyFakeOidcToken as never });
  const url = '/internal/tasks/document-stage-check';
  const auth = { authorization: `Bearer ${signFakeOidcToken({ email: SA, aud: `${BASE}${url}` })}`, 'x-cloudtasks-taskname': 'job-1-0123456789abcdef' };
  const body = { jobId: '00000000-0000-4000-8000-000000000001', documentId: '00000000-0000-4000-8000-000000000002', attempts: 1, stage: 'S' };
  assert.equal((await app.inject({ method: 'POST', url, headers: auth, payload: { ...body, jobId: 'nao-uuid' } })).json().status, 'discarded');
  assert.equal((await app.inject({ method: 'POST', url, payload: body })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: auth, payload: { jobId: 'j' } })).json().status, 'discarded');
  assert.equal((await app.inject({ method: 'POST', url, headers: auth, payload: body })).json().status, 'ok');
  assert.equal((await app.inject({ method: 'POST', url, headers: auth, payload: body })).json().status, 'duplicate');
  assert.equal(seen.length, 1);
});

test('handler: avançou/terminou → sem efeito; vencido → stalled; não vencido com etapa reiniciada → reagenda com nova chave', async () => {
  const emitted: Array<Record<string, unknown>> = [];
  let now = Date.parse('2026-12-06T10:10:00.000Z');
  const claimed = new Set<string>();
  const watchdog = new DocumentProcessingStageWatchdog({ listProcessingJobs: async () => [], claimStallEvent: async (_job, key) => !claimed.has(key) && Boolean(claimed.add(key)), emit: (e) => emitted.push(e), now: () => now });
  const snapshot = (startedAt: string) => ({ currentStage: 'S', requestId: 'r', stageStartedAt: startedAt, timeoutMs: 60_000 });
  let job: { id: string; documentId: string; attempts: number; status: string; inputSnapshot: unknown } | null = { id: 'j', documentId: 'd', attempts: 1, status: 'PROCESSING', inputSnapshot: snapshot('2026-12-06T10:00:00.000Z') };
  const rescheduled: unknown[] = [];
  const handle = createDocumentStageCheckHandler({ findJob: async () => job, watchdog, reschedule: async (i) => { rescheduled.push(i); }, now: () => now });
  const payload = { jobId: 'j', documentId: 'd', attempts: 1, stage: 'S', stageStartedAt: '2026-12-06T10:00:00.000Z' };

  assert.equal((await handle(payload)).outcome, 'stalled');
  assert.equal(emitted.length, 1); assert.equal(emitted[0]!.event, 'document_stage.stalled');
  assert.equal((await handle(payload)).outcome, 'already_emitted'); assert.equal(emitted.length, 1);

  job = { ...job!, attempts: 2 }; assert.equal((await handle(payload)).outcome, 'advanced');
  job = { ...job, attempts: 1, inputSnapshot: { ...snapshot('2026-12-06T10:00:00.000Z'), currentStage: 'OUTRA' } }; assert.equal((await handle(payload)).outcome, 'advanced');
  job = { ...job, inputSnapshot: snapshot('2026-12-06T10:00:00.000Z'), status: 'READY' }; assert.equal((await handle(payload)).outcome, 'advanced');
  job = null; assert.equal((await handle(payload)).outcome, 'advanced');
  assert.equal(emitted.length, 1);

  // mesma etapa reiniciada há pouco: ainda não venceu → reagenda para o novo prazo
  job = { id: 'j', documentId: 'd', attempts: 3, status: 'PROCESSING', inputSnapshot: snapshot('2026-12-06T10:09:30.000Z') };
  assert.equal((await handle({ ...payload, attempts: 3 })).outcome, 'not_overdue');
  assert.equal(rescheduled.length, 1);
  assert.equal((rescheduled[0] as { rescheduled: boolean }).rescheduled, true);
  assert.equal((rescheduled[0] as { keySuffix?: string }).keySuffix, undefined);
  // mesma etapa e mesmo início, mas ainda não venceu (relógio/precisão): reagenda com chave distinta, nunca deixa de checar
  job = { ...job!, inputSnapshot: snapshot('2026-12-06T10:09:50.000Z') };
  assert.equal((await handle({ ...payload, attempts: 3, stageStartedAt: '2026-12-06T10:09:50.000Z' })).outcome, 'not_overdue');
  assert.equal(rescheduled.length, 2);
  assert.match((rescheduled[1] as { keySuffix: string }).keySuffix, /^retry-\d+$/);
  now += 200_000;
  assert.equal((await handle({ ...payload, attempts: 3 })).outcome, 'stalled');
});

// ---- Postgres real descartável (FENCE_TEST_DATABASE_URL == DATABASE_URL) ----
const url = process.env.FENCE_TEST_DATABASE_URL;
const skip = !(url && process.env.DATABASE_URL === url) && 'defina FENCE_TEST_DATABASE_URL igual a DATABASE_URL (banco descartável)';
async function sql<T = Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: url }); await client.connect();
  try { await client.query('SET session_replication_role = replica'); return (await client.query(query, params)).rows as T[]; } finally { await client.end(); }
}
async function seedDocument() {
  const id = randomUUID();
  await sql(`INSERT INTO monitor_documents (id, teacher_id, monitor_id, subject_id, tag, original_name, storage_path, mime_type, size_bytes, status, updated_at)
    VALUES ($1, $2, $3, $4, 'KNOWLEDGE_BASE', 'x.pdf', 'p/x.pdf', 'application/pdf', 10, 'PROCESSING', now())`, [id, randomUUID(), randomUUID(), randomUUID()]);
  return id;
}

test('Postgres: iniciar/avançar etapa agenda a tarefa; stalled é emitido uma única vez (entregas duplicadas e concorrentes)', { skip }, async () => {
  const repository = await import('../../../repositories/document-processing-job.repository.js');
  const { prisma } = await import('../../../lib/prisma.js');
  const documentId = await seedDocument();
  const { calls, queue } = recordingQueue();
  setTaskQueueForTests(queue);
  const previous = process.env.TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK;
  process.env.TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK = 'cloudtasks';
  try {
    const job = await repository.startDocumentProcessingJob(documentId, 'CREATE_RETRIEVAL_CHUNKS');
    await repository.updateDocumentProcessingStage(documentId, 'CREATE_RETRIEVAL_CHUNKS', 'DOC_CHUNKER_HTTP', 'req-1', 1_000);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]!.opts, { idempotencyKey: `${job.id}:1:DOC_CHUNKER_HTTP`, delaySeconds: 31 });
    assert.deepEqual(calls[0]!.payload, { jobId: job.id, documentId, attempts: 1, stage: 'DOC_CHUNKER_HTTP', stageStartedAt: (calls[0]!.payload as { stageStartedAt: string }).stageStartedAt });
    await repository.updateDocumentProcessingStage(documentId, 'CREATE_RETRIEVAL_CHUNKS', 'PERSIST_DOC_CHUNKS', 'req-1', 30_000);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.opts.idempotencyKey, `${job.id}:1:PERSIST_DOC_CHUNKS`); assert.equal(calls[1]!.opts.delaySeconds, 60);

    // etapa corrente = PERSIST_DOC_CHUNKS; vence ao recuar o início
    await sql(`UPDATE document_processing_jobs SET input_snapshot = jsonb_set(input_snapshot, '{stageStartedAt}', to_jsonb((now() - interval '10 minutes')::text)) WHERE id = $1`, [job.id]);
    const events: Array<Record<string, unknown>> = [];
    const makeHandler = () => createDocumentStageCheckHandler({
      findJob: repository.findDocumentProcessingJobForStageCheck as never,
      watchdog: new DocumentProcessingStageWatchdog({ listProcessingJobs: async () => [], claimStallEvent: repository.claimDocumentProcessingStallEvent, emit: (e) => events.push(e) }),
    });
    const payload = { jobId: job.id, documentId, attempts: 1, stage: 'PERSIST_DOC_CHUNKS' };
    const results = await Promise.all(Array.from({ length: 6 }, () => makeHandler()(payload))); // instâncias separadas, entregas concorrentes
    await makeHandler()(payload); // entrega duplicada tardia
    assert.equal(events.length, 1, JSON.stringify(results));
    assert.equal(events[0]!.event, 'document_stage.stalled');
    assert.equal(results.filter((r) => r.outcome === 'stalled').length, 1);

    // TOCTOU: leitura antiga da etapa anterior + avanço não gera stalled falso nem marca a etapa nova
    assert.equal(await repository.claimDocumentProcessingStallEvent({ id: job.id, attempts: 1 }, `${job.id}:1:DOC_CHUNKER_HTTP`), false);
    assert.equal((await sql<{ k: string | null }>(`SELECT input_snapshot->>'stallEventKey' AS k FROM document_processing_jobs WHERE id = $1`, [job.id]))[0]!.k, `${job.id}:1:PERSIST_DOC_CHUNKS`);
    // etapa antiga já substituída → sem efeito
    assert.equal((await makeHandler()({ ...payload, stage: 'DOC_CHUNKER_HTTP' })).outcome, 'advanced');
    // job concluído → sem efeito
    await sql(`UPDATE document_processing_jobs SET status = 'READY' WHERE id = $1`, [job.id]);
    assert.equal((await makeHandler()(payload)).outcome, 'advanced');
    assert.equal(events.length, 1);
  } finally {
    setTaskQueueForTests(undefined);
    if (previous === undefined) delete process.env.TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK; else process.env.TASK_QUEUE_DRIVER_DOCUMENT_STAGE_CHECK = previous;
    await sql('DELETE FROM document_processing_jobs WHERE document_id = $1', [documentId]);
    await sql('DELETE FROM monitor_documents WHERE id = $1', [documentId]);
    await prisma.$disconnect();
  }
});

test('stage-check: job inexistente ou já finalizado responde sem erro (2xx, sem retry) e sem acionar o watchdog', async () => {
  const { createDocumentStageCheckHandler } = await import('../../../worker/services/document-stage-check.service.js');
  let checked = 0;
  const watchdog = { checkJob: async () => { checked += 1; return 'not_overdue' as never; } };
  const payload = { jobId: 'j', documentId: 'd', attempts: 1, stage: 'PARSE' };
  for (const found of [null, { id: 'j', documentId: 'd', attempts: 1, status: 'COMPLETED', inputSnapshot: null }, { id: 'j', documentId: 'd', attempts: 1, status: 'FAILED', inputSnapshot: null }]) {
    const out = await createDocumentStageCheckHandler({ findJob: async () => found as never, watchdog })(payload);
    assert.equal(out.outcome, 'advanced');
  }
  assert.equal(checked, 0);
});
