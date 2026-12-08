import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startQueueConsumers, type WorkerConstructor } from '../queue-consumers.js';

const ALL = ['monitor-documents', 'monitor-weekly-simulations', 'payments-webhooks', 'monitor-question-bank-materialization'];
const envFor = (drivers: Record<string, 'bullmq' | 'cloudtasks'>) => ({
  TASK_QUEUE_DRIVER_MONITOR_DOCUMENTS: drivers['monitor-documents'],
  TASK_QUEUE_DRIVER_MONITOR_WEEKLY_SIMULATIONS: drivers['monitor-weekly-simulations'],
  TASK_QUEUE_DRIVER_PAYMENTS_WEBHOOKS: drivers['payments-webhooks'],
  TASK_QUEUE_DRIVER_MONITOR_QUESTION_BANK_MATERIALIZATION: drivers['monitor-question-bank-materialization'],
});

function harness() {
  const created: Array<{ name: string; options: Record<string, unknown>; processor: (job: any) => Promise<unknown>; listeners: string[]; closed: boolean }> = [];
  const Worker = class {
    entry;
    constructor(name: string, processor: (job: any) => Promise<unknown>, options: Record<string, unknown>) {
      this.entry = { name, options, processor, listeners: [] as string[], closed: false }; created.push(this.entry);
    }
    on(event: string) { this.entry.listeners.push(event); return this; }
    async close() { this.entry.closed = true; }
  } as unknown as WorkerConstructor;
  const connections: string[] = []; const extraClosed: string[] = []; const calls: string[] = [];
  const handlers = {
    document: async () => calls.push('document'), weeklySimulation: async () => calls.push('weekly'),
    paymentWebhook: async () => calls.push('payment'), questionBank: async () => calls.push('questionBank'),
  };
  return { created, connections, extraClosed, calls, deps: { Worker, handlers, connectionFor: (q: string) => { connections.push(q); return { conn: q }; }, closeExtra: async (q: string) => { extraClosed.push(q); }, environment: 'production' as const } };
}

test('todas em cloudtasks: nenhum Worker, nenhuma conexão de fila, nenhum listener', async () => {
  const h = harness();
  const consumers = await startQueueConsumers({ ...h.deps, env: envFor(Object.fromEntries(ALL.map((q) => [q, 'cloudtasks']))) } as never);
  assert.deepEqual(consumers.queues, []); assert.equal(h.created.length, 0); assert.deepEqual(h.connections, []);
  await consumers.close(); assert.deepEqual(h.extraClosed, []);
});

test('todas em bullmq (inclusive padrão sem variável): 4 Workers com listeners, conexão por fila e close de todos', async () => {
  for (const env of [envFor(Object.fromEntries(ALL.map((q) => [q, 'bullmq']))), {}]) {
    const h = harness();
    const consumers = await startQueueConsumers({ ...h.deps, env } as never);
    assert.deepEqual(h.created.map((w) => w.name), ALL); assert.deepEqual(h.connections, ALL);
    assert.ok(h.created.every((w) => w.listeners.length > 0));
    assert.deepEqual(h.created.map((w) => w.options.concurrency), [2, 2, 4, 2]);
    await consumers.close();
    assert.ok(h.created.every((w) => w.closed)); assert.deepEqual(h.extraClosed, ALL);
  }
});

test('workers usam prefixo BullMQ compatível com o ambiente', async () => {
  for (const [environment, expectedPrefix] of [['production', 'bull'], ['sandbox', 'sandbox:bull']] as const) {
    const h = harness();
    const consumers = await startQueueConsumers({ ...h.deps, environment, env: envFor(Object.fromEntries(ALL.map((q) => [q, 'bullmq']))) } as never);
    assert.ok(h.created.every((worker) => worker.options.prefix === expectedPrefix));
    await consumers.close();
    assert.ok(h.created.every((worker) => worker.closed));
  }
});

test('misto: só as filas em bullmq têm Worker e conexão; o processor delega ao handler certo', async () => {
  const h = harness();
  const consumers = await startQueueConsumers({ ...h.deps, env: envFor({ 'monitor-documents': 'cloudtasks', 'monitor-weekly-simulations': 'bullmq', 'payments-webhooks': 'cloudtasks', 'monitor-question-bank-materialization': 'bullmq' }) } as never);
  assert.deepEqual(consumers.queues, ['monitor-weekly-simulations', 'monitor-question-bank-materialization']);
  assert.deepEqual(h.connections, ['monitor-weekly-simulations', 'monitor-question-bank-materialization']);
  await h.created[0]!.processor({ id: 'j', data: { simulationId: 's' }, attemptsMade: 0, opts: {} });
  await h.created[1]!.processor({ id: 'k', data: { runId: 'r' }, attemptsMade: 1, opts: { attempts: 3 } });
  assert.deepEqual(h.calls, ['weekly', 'questionBank']);
  await consumers.close(); assert.ok(h.created.every((w) => w.closed));
});

test('worker.ts não importa estaticamente módulos que abrem conexão de fila no import', () => {
  const source = readFileSync(new URL('../../worker.ts', import.meta.url), 'utf8');
  const staticImports = [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  for (const eager of ['./queues/document.queue.js', './queues/weekly-simulation.queue.js', './queues/question-bank-materialization.queue.js', 'bullmq']) {
    assert.ok(!staticImports.includes(eager), `import estático proibido: ${eager}`);
  }
  assert.doesNotMatch(source, /new Worker</);
});

test('close continua nas demais filas quando um Worker ou closeExtra falha', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const closed: string[] = []; const extra: string[] = [];
  const Worker = class {
    constructor(readonly name: string) {}
    on() { return this; }
    async close() { if (this.name === 'monitor-weekly-simulations') throw new Error('close falhou'); closed.push(this.name); }
  } as unknown as WorkerConstructor;
  const consumers = await startQueueConsumers({
    Worker, env: {}, connectionFor: () => ({}),
    environment: 'production',
    handlers: { document: async () => 0, weeklySimulation: async () => 0, paymentWebhook: async () => 0, questionBank: async () => 0 },
    closeExtra: async (q) => { if (q === 'payments-webhooks') throw new Error('extra falhou'); extra.push(q); },
  });
  const result = await consumers.close();
  assert.deepEqual(closed, ['monitor-documents', 'payments-webhooks', 'monitor-question-bank-materialization']);
  assert.deepEqual(extra, ['monitor-documents', 'monitor-weekly-simulations', 'monitor-question-bank-materialization']);
  assert.deepEqual(result.failures, ['monitor-weekly-simulations', 'payments-webhooks']);
});
