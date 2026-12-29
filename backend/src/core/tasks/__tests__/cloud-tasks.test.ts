import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { CloudTasksTaskQueue } from '../drivers/cloud-tasks-task-queue.js';
import { BullMqTaskQueue } from '../drivers/bullmq-task-queue.js';
import { RoutingTaskQueue } from '../index.js';
import { internalTaskRoutes } from '../internal-task-routes.js';
import { InMemoryProcessedTaskStore, runIdempotent, TaskLeaseLostError } from '../processed-tasks.js';
import { cloudTaskId, PermanentTaskError, resolveTaskQueueDriver, type QueueName, type TaskHandlers } from '../task-queue.js';
import { signFakeOidcToken, verifyFakeOidcToken } from './helpers/fake-oidc.js';
import { makeTaskPayload } from './helpers/payload-factory.js';
import { FakeClock } from './helpers/fake-clock.js';
import { ProcessPaymentWebhookUseCase } from '../../../modules/payments/application/commands/process-webhook.use-case.js';
import { createPaymentWebhookTaskHandler } from '../../../modules/payments/jobs/payment-webhook.processor.js';

const SA = 'tasks-invoker@assitente-de-ia.iam.gserviceaccount.com';
const BASE = 'https://api.example.test';

function fakeClient() {
  const calls: { parent: string; task: Record<string, any> }[] = [];
  const names = new Set<string>();
  return {
    calls,
    queuePath: (p: string, l: string, q: string) => `projects/${p}/locations/${l}/queues/${q}`,
    async createTask(request: { parent: string; task: Record<string, any> }) {
      if (names.has(request.task.name)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
      names.add(request.task.name);
      calls.push(request);
      return [request.task];
    },
  };
}

// CA1
test('CloudTasksTaskQueue monta nome, URL, OIDC, delay e payload', async () => {
  const client = fakeClient();
  const queue = new CloudTasksTaskQueue(client, { project: 'p', location: 'southamerica-east1', invokerServiceAccount: SA, baseUrl: `${BASE}/` });
  const before = Math.floor(Date.now() / 1000);
  await queue.enqueue('payments-webhooks', { eventId: 'evt:1' }, { idempotencyKey: 'evt:1', delaySeconds: 30 });
  const { parent, task } = client.calls[0]!;
  assert.equal(parent, 'projects/p/locations/southamerica-east1/queues/payments-webhooks');
  assert.equal(task.name, `${parent}/tasks/${cloudTaskId('payments-webhooks', 'evt:1')}`);
  assert.match(String(task.name.split('/tasks/')[1]), /^[A-Za-z0-9_-]{1,500}$/);
  assert.equal(task.httpRequest.url, `${BASE}/internal/tasks/payments-webhook`);
  assert.equal(task.httpRequest.httpMethod, 'POST');
  assert.deepEqual(task.httpRequest.oidcToken, { serviceAccountEmail: SA, audience: `${BASE}/internal/tasks/payments-webhook` });
  assert.deepEqual(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString()), { eventId: 'evt:1' });
  assert.ok(task.scheduleTime.seconds >= before + 30 && task.scheduleTime.seconds <= before + 32);
});

test('CloudTasksTaskQueue trata nome repetido como dedupe e chaves distintas não colidem', async () => {
  const client = fakeClient();
  const queue = new CloudTasksTaskQueue(client, { project: 'p', location: 'l', invokerServiceAccount: SA, baseUrl: BASE, audience: 'aud-fixa' });
  await queue.enqueue('monitor-documents', { documentId: 'd1' }, { idempotencyKey: 'd1:process' });
  await queue.enqueue('monitor-documents', { documentId: 'd1' }, { idempotencyKey: 'd1:process' });
  await queue.enqueue('monitor-documents', { documentId: 'd1' }, { idempotencyKey: 'd1_process' });
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0]!.task.httpRequest.oidcToken.audience, 'aud-fixa');
  assert.equal(client.calls[0]!.task.scheduleTime, undefined);
  assert.throws(() => cloudTaskId('monitor-documents', ' '));
});

test('seleção de driver por fila e BullMQ preserva jobOptions', async () => {
  assert.equal(resolveTaskQueueDriver('payments-webhooks', {}), 'bullmq');
  assert.equal(resolveTaskQueueDriver('payments-webhooks', { TASK_QUEUE_DRIVER_PAYMENTS_WEBHOOKS: 'cloudtasks' }), 'cloudtasks');
  assert.throws(() => resolveTaskQueueDriver('monitor-documents', { TASK_QUEUE_DRIVER_MONITOR_DOCUMENTS: 'sqs' }));
  const added: unknown[][] = []; const cloud: string[] = [];
  const routing = new RoutingTaskQueue({
    env: { TASK_QUEUE_DRIVER_PAYMENTS_WEBHOOKS: 'cloudtasks' },
    createCloud: () => ({ enqueue: async (q) => { cloud.push(q); } }),
    resolveBull: () => ({ queue: { add: async (...args: unknown[]) => { added.push(args); return {} as never; } }, jobName: 'process-document', jobOptions: { attempts: 3 } }),
  });
  await routing.enqueue('payments-webhooks', { eventId: 'e' }, { idempotencyKey: 'e' });
  await routing.enqueue('monitor-documents', { documentId: 'd' }, { idempotencyKey: 'd:process', delaySeconds: 2, bullmqJobOptions: { attempts: 2 } });
  assert.deepEqual(cloud, ['payments-webhooks']);
  assert.deepEqual(added[0], ['process-document', { documentId: 'd' }, { attempts: 2, jobId: 'd_process', delay: 2000 }]);
  assert.ok(new BullMqTaskQueue(() => { throw new Error('x'); }));
});

async function buildApp(handlers: TaskHandlers, store = new InMemoryProcessedTaskStore()) {
  const app = Fastify();
  await app.register(internalTaskRoutes, { handlers, invokerServiceAccount: SA, baseUrl: BASE, store, verify: verifyFakeOidcToken as never });
  return app;
}
const routeOf: Record<QueueName, string> = { 'payments-webhooks': 'payments-webhook', 'monitor-documents': 'document', 'monitor-question-bank-materialization': 'question-bank', 'monitor-weekly-simulations': 'weekly-simulation', 'document-stage-check': 'document-stage-check', 'video-processing': 'video-processing', 'document-reading-copy': 'document-reading-copy', 'email-outbox': 'email-outbox' };
const tokenFor = (route: string, email = SA) => `Bearer ${signFakeOidcToken({ email, aud: `${BASE}/internal/tasks/${route}` })}`;

// CA2
test('rotas internas: auth, transitório, permanente e inválido', async () => {
  let mode: 'ok' | 'transient' | 'permanent' = 'ok';
  const app = await buildApp({ 'monitor-documents': async () => { if (mode === 'transient') throw new Error('db down'); if (mode === 'permanent') throw new PermanentTaskError('doc removido'); } });
  const url = '/internal/tasks/document';
  const send = (headers: Record<string, string>, payload: unknown = makeTaskPayload('monitor-documents'), taskName = `t-${Math.random()}`) =>
    app.inject({ method: 'POST', url, headers: { 'x-cloudtasks-taskname': taskName, 'x-cloudtasks-taskretrycount': '2', ...headers }, payload: payload as never });

  assert.equal((await send({})).statusCode, 401);
  assert.equal((await send({ authorization: 'Bearer lixo' })).statusCode, 401);
  assert.equal((await send({ authorization: `Bearer ${signFakeOidcToken({ email: SA, aud: `${BASE}/outra` })}` })).statusCode, 401);
  assert.equal((await send({ authorization: tokenFor('document', 'intruso@x.iam.gserviceaccount.com') })).statusCode, 403);
  assert.equal((await send({ authorization: tokenFor('document') })).statusCode, 200);
  mode = 'transient';
  assert.equal((await send({ authorization: tokenFor('document') })).statusCode, 500);
  mode = 'permanent';
  const permanent = await send({ authorization: tokenFor('document') });
  assert.equal(permanent.statusCode, 200); assert.equal(permanent.json().status, 'discarded');
  const invalid = await send({ authorization: tokenFor('document') }, { foo: 1 });
  assert.equal(invalid.statusCode, 200); assert.equal(invalid.json().reason, 'invalid_payload');
  assert.equal((await app.inject({ method: 'POST', url: '/internal/tasks/desconhecida', headers: { authorization: tokenFor('desconhecida') }, payload: {} })).statusCode, 404);
  await app.close();
});

test('transitório libera nova tentativa e contexto recebe tentativa', async () => {
  const attempts: number[] = []; let fail = true;
  const app = await buildApp({ 'monitor-question-bank-materialization': async (_p, ctx) => { attempts.push(ctx.attempt); if (fail) { fail = false; throw new Error('x'); } } });
  const req = (retry: string) => app.inject({ method: 'POST', url: '/internal/tasks/question-bank', headers: { authorization: tokenFor('question-bank'), 'x-cloudtasks-taskname': 'run-1', 'x-cloudtasks-taskretrycount': retry }, payload: { runId: 'r1' } });
  assert.equal((await req('0')).statusCode, 500);
  assert.equal((await req('1')).statusCode, 200);
  assert.deepEqual(attempts, [1, 2]);
  await app.close();
});

// CA3 — filas genéricas
for (const queue of ['monitor-documents', 'monitor-question-bank-materialization', 'monitor-weekly-simulations'] as const) {
  test(`idempotência: ${queue} entregue 2x aplica efeito 1x`, async () => {
    let effects = 0;
    const app = await buildApp({ [queue]: async () => { effects += 1; } } as TaskHandlers);
    const route = routeOf[queue];
    const req = () => app.inject({ method: 'POST', url: `/internal/tasks/${route}`, headers: { authorization: tokenFor(route), 'x-cloudtasks-taskname': 'mesma-tarefa' }, payload: makeTaskPayload(queue) as never });
    const [a, b] = [await req(), await req()];
    assert.equal(a.statusCode, 200); assert.equal(b.statusCode, 200); assert.equal(b.json().status, 'duplicate');
    assert.equal(effects, 1);
    await app.close();
  });
}

test('idempotência: entrega concorrente em andamento retorna 503', async () => {
  let release!: () => void;
  const app = await buildApp({ 'monitor-weekly-simulations': () => new Promise<void>((resolve) => { release = resolve; }) });
  const req = () => app.inject({ method: 'POST', url: '/internal/tasks/weekly-simulation', headers: { authorization: tokenFor('weekly-simulation'), 'x-cloudtasks-taskname': 'w1' }, payload: { simulationId: 's1' } });
  const first = req();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await req()).statusCode, 503);
  release();
  assert.equal((await first).statusCode, 200);
  await app.close();
});

// CA3 — pagamentos: reivindicação do evento (controle existente) impede liberar acesso 2x
test('idempotência: payments-webhooks entregue 2x libera acesso 1x', async () => {
  const state = new Map<string, string>([['evt_1', 'RECEIVED']]);
  let accessGranted = 0; let invalidations = 0;
  const repository = {
    async claim(id: string) {
      if (state.get(id) !== 'RECEIVED') return null;
      state.set(id, 'PROCESSING');
      return { id, eventType: 'PAYMENT_RECEIVED', environment: 'SANDBOX', payload: { payment: { id: 'pay_1' } }, createdAt: new Date(), attempts: 1 };
    },
    async markProcessed(id: string) { state.set(id, 'PROCESSED'); },
    async markWaitingCorrelation() { throw new Error('inesperado'); },
    async markFailed(id: string) { state.set(id, 'FAILED'); },
  };
  const payments = { async applyPaymentEvent() { accessGranted += 1; return { updatedRows: 1, accessGranted: true, studentId: 'stu_1' }; } };
  const useCase = new ProcessPaymentWebhookUseCase(repository as never, undefined, payments as never, async () => { invalidations += 1; });
  const app = await buildApp({ 'payments-webhooks': createPaymentWebhookTaskHandler(useCase) });
  const req = () => app.inject({ method: 'POST', url: '/internal/tasks/payments-webhook', headers: { authorization: tokenFor('payments-webhook'), 'x-cloudtasks-taskname': 'evt_1' }, payload: { eventId: 'evt_1' } });
  assert.equal((await req()).statusCode, 200);
  assert.equal((await req()).statusCode, 200);
  assert.equal(accessGranted, 1); assert.equal(invalidations, 1); assert.equal(state.get('evt_1'), 'PROCESSED');
  await app.close();
});

test('lease renovado durante execução longa impede segunda execução', async () => {
  const clock = new FakeClock();
  const store = new InMemoryProcessedTaskStore(clock.now); let effects = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = runIdempotent(store, 'monitor-documents', 'longa', async () => { effects += 1; await gate; }, { leaseMs: 30, clock });
  for (let i = 0; i < 12; i += 1) { clock.tick(10); for (let k = 0; k < 5; k += 1) await Promise.resolve(); } // 120 ms > lease, com renovações
  await assert.rejects(runIdempotent(store, 'monitor-documents', 'longa', async () => { effects += 1; }, { leaseMs: 30, clock }), { name: 'TaskInProgressError' });
  release();
  await first;
  assert.equal(effects, 1);
});

test('execução que perdeu o lease não grava conclusão sobre a nova', async () => {
  const store = new InMemoryProcessedTaskStore();
  const stolen = runIdempotent(store, 'monitor-documents', 'perdida', async () => {
    const row = store.rows.get('monitor-documents\0perdida')!; row.leaseUntil = 0; // simula processo congelado
    assert.equal((await store.claim('monitor-documents', 'perdida', 60_000)).status, 'claimed');
  }, { leaseMs: 60_000 });
  await assert.rejects(stolen, (e) => e instanceof TaskLeaseLostError);
  assert.equal(store.rows.get('monitor-documents\0perdida')!.status, 'PROCESSING');
});

test('tarefa autenticada sem X-CloudTasks-TaskName é descartada sem efeito', async () => {
  let effects = 0;
  const app = await buildApp({ 'monitor-documents': async () => { effects += 1; } });
  const req = () => app.inject({ method: 'POST', url: '/internal/tasks/document', headers: { authorization: tokenFor('document') }, payload: { documentId: 'd1' } });
  const [a, b] = [await req(), await req()];
  assert.equal(a.statusCode, 200); assert.equal(a.json().reason, 'missing_task_name'); assert.equal(b.statusCode, 200);
  assert.equal(effects, 0);
  await app.close();
});

test('webhook de pagamento ainda pendente responde 503 para o Cloud Tasks retentar; terminado responde 200', async () => {
  let pending = true;
  const useCase = { async execute() { return { skipped: true }; } };
  const app = await buildApp({ 'payments-webhooks': createPaymentWebhookTaskHandler(useCase, { async isStillPending() { return pending; } }) });
  const req = () => app.inject({ method: 'POST', url: '/internal/tasks/payments-webhook', headers: { authorization: tokenFor('payments-webhook'), 'x-cloudtasks-taskname': 'evt_p' }, payload: { eventId: 'evt_p' } });
  assert.equal((await req()).statusCode, 503);
  pending = false;
  assert.equal((await req()).statusCode, 200);
  await app.close();
});
