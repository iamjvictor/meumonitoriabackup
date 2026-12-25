import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  CloudRunJobFetchAdapter,
  GcsCloudRunJobObjectStore,
  type CloudRunJobLedger,
  type CloudRunJobObjectStore,
  type CloudRunJobRecord,
} from '../cloud-run-job-fetch.adapter.js';

const documentId = '9d1b9d3e-e8c2-4f18-90a9-5b4b12f9f712';
const requestId = 'e971f85d-84ec-4aad-b102-d8fd59bf72e2';
const runId = '379501ed-3093-4ec4-88a5-013892e42a04';
const imageDigest = `sha256:${'a'.repeat(64)}`;
const inputBytes = Buffer.from('%PDF-1.4\nsynthetic fixture');
const inputHash = createHash('sha256').update(inputBytes).digest('hex');

class MemoryLedger implements CloudRunJobLedger {
  rows = new Map<string, CloudRunJobRecord>();
  async claim(candidate: CloudRunJobRecord, staleBefore: Date) {
    const existing = this.rows.get(candidate.idempotencyKey);
    if (!existing) { this.rows.set(candidate.idempotencyKey, candidate); return { owner: true, record: candidate }; }
    if (existing.status === 'FAILED' || (existing.status === 'SUBMITTING' && existing.metrics.submissionUncertain !== true && existing.startedAt < staleBefore)) {
      const claimed = { ...candidate, id: existing.id };
      this.rows.set(candidate.idempotencyKey, claimed);
      return { owner: true, record: claimed };
    }
    return { owner: false, record: existing };
  }
  async find(key: string) { return this.rows.get(key) ?? null; }
  async update(id: string, patch: Partial<CloudRunJobRecord>) {
    const row = [...this.rows.values()].find((value) => value.id === id);
    if (row) this.rows.set(row.idempotencyKey, { ...row, ...patch });
  }
  async listRunning(limit: number, afterId?: string) { return [...this.rows.values()].filter((row) => row.status === 'RUNNING' && (!afterId || row.id > afterId)).sort((a,b) => a.id.localeCompare(b.id)).slice(0, limit); }
  async listSubmittingUncertain(limit: number, afterId?: string) { return [...this.rows.values()].filter((row) => row.status === 'SUBMITTING' && row.metrics.submissionUncertain === true && (!afterId || row.id > afterId)).sort((a,b) => a.id.localeCompare(b.id)).slice(0, limit); }
  async updateRunning(id: string, expectedUpdatedAt: Date, patch: Partial<CloudRunJobRecord>) {
    const row = [...this.rows.values()].find((value) => value.id === id);
    if (!row || row.status !== 'RUNNING' || row.updatedAt.getTime() !== expectedUpdatedAt.getTime()) return false;
    await this.update(id, patch);
    return true;
  }
  async updateSubmitting(id: string, expectedUpdatedAt: Date, patch: Partial<CloudRunJobRecord>) {
    const row = [...this.rows.values()].find((value) => value.id === id);
    if (!row || row.status !== 'SUBMITTING' || row.updatedAt.getTime() !== expectedUpdatedAt.getTime()) return false;
    await this.update(id, patch);
    return true;
  }
}

class MemoryObjects implements CloudRunJobObjectStore {
  inputs = new Map<string, Buffer>();
  outputs = new Map<string, { bytes: Buffer; generation: number; contentType: string; metadata: Record<string, string> }>();
  async putInput(key: string, bytes: Buffer) { this.inputs.set(key, bytes); return 7; }
  async getOutput(key: string, maxBytes: number) {
    const output = this.outputs.get(key) ?? null;
    if (output && output.bytes.length > maxBytes) throw new Error('test output limit');
    return output;
  }
}

function makeAdapter(input: { queueWaitMs?: number; sourceBucket?: string; maxSourceBytes?: number; executionFails?: boolean; mode: string; outputBody?: Buffer; failRun?: boolean; legacyOutput?: boolean; badLegacyFingerprint?: boolean; ledger?: MemoryLedger; objects?: MemoryObjects; keyPrefix?: string; overrideFetch?: typeof fetch; now?: () => Date; sleep?: (ms: number) => Promise<void>; lostRun?: 'network-error' | 'accepted-response-lost'; recovery?: { minAgeMs?: number; maxAgeMs?: number }; executions?: Array<{ name: string; template: { containers: Array<{ env: Array<{ name: string; value: unknown }>; args: string[] }> } }> }) {
  const ledger = input.ledger ?? new MemoryLedger();
  const objects = input.objects ?? new MemoryObjects();
  const logs: Array<Record<string, unknown>> = [];
  let starts = 0;
  const dispatched: Array<{ name: string; template: { containers: Array<{ env: Array<{ name: string; value: unknown }>; args: string[] }> } }> = input.executions ?? [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    if (href.endsWith(':run')) {
      if (input.lostRun === 'network-error') throw new TypeError('simulated transport failure before dispatch');
      starts++;
      if (input.failRun) return Response.json({ error: { code: 'denied' } }, { status: 403 });
      const override = JSON.parse(String(init?.body)).overrides.containerOverrides[0];
      const args = override.args as string[];
      const arg = (name: string) => {
        const value = args[args.indexOf(name) + 1];
        assert.ok(value);
        return value;
      };
      const mode = arg('--mode');
      const document = arg('--document-id');
      const request = arg('--request-id');
      const sha = arg('--sha256');
      const inputKey = arg('--input-key');
      const inputGeneration = Number(arg('--input-generation'));
      const body = input.outputBody ?? Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: request, status: 'completed', doc_hash: sha }));
      const outputKey = arg('--output-key');
      const batchRequest = JSON.parse(override.env.find((item: { name: string }) => item.name === 'JOB_BATCH_REQUEST').value);
      const fingerprint = createHash('sha256').update(JSON.stringify(sortKeys({
        contract: 'cloud-run-parser-job/v1', parser: '2.122.0', input_key: inputKey, generation: inputGeneration,
        sha256: sha, document_id: document, request_id: request, run_id: batchRequest?.runId ?? request,
        mode, batch_request: batchRequest, ocr: true, image_digest: imageDigest,
      }))).digest('hex');
      objects.outputs.set(outputKey!, {
        bytes: body, generation: 11, contentType: mode === 'inspect' ? 'application/vnd.knowledge-inspect.v1+json' : mode === 'batch' ? 'application/vnd.knowledge-batch.v1+json' : mode === 'chunk-v2' ? 'application/vnd.doc-chunker.v2+zip' : 'application/json',
        metadata: input.legacyOutput ? {
          'contract-version': 'cloud-run-parser-job/v1', 'job-fingerprint': input.badLegacyFingerprint ? `${fingerprint.slice(0, -1)}${fingerprint.endsWith('0') ? '1' : '0'}` : fingerprint,
          'output-sha256': createHash('sha256').update(body).digest('hex'), 'parser-version': '2.122.0',
        } : {
          'output-sha256': createHash('sha256').update(body).digest('hex'), 'input-sha256': sha,
          'document-id': document, 'request-id': request, 'run-id': batchRequest?.runId ?? request, mode, 'image-digest': imageDigest, 'input-generation': '7',
        },
      });
      dispatched.push({
        name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-lost-1',
        template: { containers: [{ env: [...override.env, { name: 'JOB_DOCUMENT_ID', value: document }, { name: 'JOB_REQUEST_ID', value: request }], args }] },
      });
      if (input.lostRun === 'accepted-response-lost') throw new TypeError('simulated lost response after acceptance');
      return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' });
    }
    if (href.includes('/executions?') || href.includes('/executions&')) return Response.json({ executions: dispatched });
    if (href.endsWith('/operations/operation-1')) return Response.json({ done: true, response: { name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-1' } });
    if (href.endsWith('/executions/execution-1') && input.executionFails) return Response.json({ completionTime: '2026-11-29T12:00:00Z', conditions: [{ type: 'Completed', state: 'CONDITION_FAILED', executionReason: 'NON_ZERO_EXIT_CODE' }] });
    if (href.endsWith('/executions/execution-1')) return Response.json({ completionTime: '2026-11-29T12:00:00Z', conditions: [{ type: 'Completed', state: 'CONDITION_SUCCEEDED' }] });
    if (href.endsWith('/executions/execution-lost-1')) return Response.json({ completionTime: '2026-11-29T12:00:00Z', conditions: [{ type: 'Completed', state: 'CONDITION_SUCCEEDED' }] });
    throw new Error(`Unexpected URL ${href}`);
  };
  const adapter = new CloudRunJobFetchAdapter({
    project: 'test', region: 'us-central1', job: 'parser', inputBucket: 'input-bucket', outputBucket: 'output-bucket',
    imageDigest, enableOcr: true, pollIntervalMs: 1, timeoutMs: 10_000, ledger, objectStore: objects,
    ...(input.queueWaitMs ? { queueWaitMs: input.queueWaitMs } : {}),
    ...(input.keyPrefix !== undefined ? { keyPrefix: input.keyPrefix } : {}),
    ...(input.sourceBucket ? { sourceBucket: input.sourceBucket } : {}),
    ...(input.maxSourceBytes ? { maxSourceBytes: input.maxSourceBytes } : {}),
    ...(input.recovery ? { submissionRecoveryMinAgeMs: input.recovery.minAgeMs, submissionRecoveryMaxAgeMs: input.recovery.maxAgeMs } : {}),
    auth: { getClient: async () => ({ getAccessToken: async () => ({ token: 'fake-test-token' }) }) } as never,
    fetchImpl: input.overrideFetch ?? fetchImpl, now: input.now, sleep: input.sleep ?? (async () => undefined), logger: (_event, fields) => logs.push(fields),
  });
  return { adapter, ledger, objects, starts: () => starts, logs, dispatched: () => dispatched };
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, sortKeys(item)]));
  return value;
}

function formRequest(path: string, extraHeaders: Record<string, string> = {}, requestBody?: Record<string, unknown>) {
  const form = new FormData();
  form.append('file', new Blob([inputBytes], { type: 'application/pdf' }), 'synthetic.pdf');
  if (requestBody) form.append('request', JSON.stringify(requestBody));
  const headers: Record<string, string> = { 'X-Document-Id': documentId, 'X-Request-Id': requestId, 'X-Expected-SHA256': inputHash, ...extraHeaders };
  return new Request(`https://parser.test${path}`, { method: 'POST', body: form, headers });
}

test('preserva o contrato HTTP v1 e lê o resultado do objeto GCS validado', async () => {
  const output = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  const { adapter, ledger, objects, starts, logs } = makeAdapter({ mode: 'chunk-v1', outputBody: output });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 200, `${JSON.stringify(await response.clone().json())} ${JSON.stringify(logs)}`);
  assert.equal(response.headers.get('X-Request-Id'), requestId);
  assert.equal(response.headers.get('Content-Type'), 'application/json');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), output);
  assert.equal(starts(), 1);
  assert.equal(objects.inputs.size, 1);
  assert.equal([...ledger.rows.values()][0]?.status, 'COMPLETED');
});

test('falha transitória ao consultar operação não transforma job remoto em FAILED', async () => {
  class RunningLedger extends MemoryLedger {
    override async claim(candidate: CloudRunJobRecord) {
      const record: CloudRunJobRecord = { ...candidate, status: 'RUNNING', metrics: { ...candidate.metrics, operationName: 'projects/test/locations/us-central1/operations/operation-1' } };
      this.rows.set(record.idempotencyKey, record);
      return { owner: false, record };
    }
  }
  const ledger = new RunningLedger();
  const { adapter } = makeAdapter({ mode: 'chunk-v1', ledger, overrideFetch: async () => Response.json({}, { status: 503 }) });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 502);
  assert.equal([...ledger.rows.values()][0]!.status, 'RUNNING');
});

test('timeout ao iniciar job é resultado incerto e não permite reenvio automático', async () => {
  const ledger = new MemoryLedger();
  const { adapter } = makeAdapter({ mode: 'chunk-v1', ledger, overrideFetch: async () => { throw new DOMException('resposta perdida', 'TimeoutError'); } });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 504);
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'SUBMITTING');
  assert.equal(row.metrics.submissionUncertain, true);
  const claim = await ledger.claim({ ...row, startedAt: new Date() }, new Date(Date.now() + 3600_000));
  assert.equal(claim.owner, false);
});

test('claim antigo não inicia job depois de perder a posse para outra tentativa', async () => {
  class LostClaimLedger extends MemoryLedger {
    override async updateSubmitting(id: string) {
      const row = [...this.rows.values()].find((value) => value.id === id)!;
      await this.update(id, { status: 'RUNNING', metrics: { ...row.metrics, operationName: 'projects/test/locations/us-central1/operations/operation-1' } });
      return false;
    }
  }
  const ledger = new LostClaimLedger(); let dispatches = 0;
  const { adapter } = makeAdapter({ mode: 'chunk-v1', ledger, overrideFetch: async (url) => {
    if (String(url).endsWith(':run')) { dispatches++; throw new Error('não deveria iniciar'); }
    return Response.json({ done: true, error: { code: 4 } });
  } });
  assert.equal((await adapter.fetch(formRequest('/chunk'))).status, 502);
  assert.equal(dispatches, 0);
});

test('espera local expira com execução ativa e nova consulta registra falha terminal sem redispatch', async () => {
  const ledger = new MemoryLedger();
  const objects = new MemoryObjects();
  let timestamp = Date.now();
  let dispatches = 0;
  let done = false;
  const fetchMock: typeof fetch = async (url) => {
    if (String(url).endsWith(':run')) {
      dispatches++;
      return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' });
    }
    return done
      ? Response.json({ done: true, error: { code: 4 } })
      : Response.json({ done: false });
  };
  const make = () => makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: fetchMock,
    now: () => new Date(timestamp), sleep: async () => { timestamp += 11_000; } });
  const active = await make().adapter.fetch(formRequest('/chunk'));
  assert.equal(active.status, 504);
  assert.equal([...ledger.rows.values()][0]!.status, 'RUNNING');
  done = true;
  const failed = await make().adapter.fetch(formRequest('/chunk'));
  assert.equal(failed.status, 502);
  assert.equal([...ledger.rows.values()][0]!.status, 'FAILED');
  assert.equal([...ledger.rows.values()][0]!.metrics.terminalReason, 'OPERATION_ERROR_4');
  assert.equal(dispatches, 1);
});

test('espera por vaga na região tem teto próprio e não gasta o prazo do job, que conta do início', async () => {
  const run = async (polls: { queued: number; running: number }) => {
    const begin = Date.now(); let timestamp = begin; let poll = 0; let started = 0;
    const { adapter } = makeAdapter({ mode: 'chunk-v1', queueWaitMs: 60_000, now: () => new Date(timestamp), sleep: async () => { timestamp += 4_000; }, overrideFetch: async (url) => {
      if (String(url).endsWith(':run')) return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' });
      poll += 1;
      const createTime = new Date(begin).toISOString();
      if (poll <= polls.queued) return Response.json({ metadata: { createTime } });
      started ||= timestamp;
      if (poll <= polls.queued + polls.running) return Response.json({ metadata: { createTime, startTime: new Date(started).toISOString() } });
      return Response.json({ done: true, error: { code: 4 } });
    } });
    const response = await adapter.fetch(formRequest('/chunk'));
    return { result: `${response.status} ${JSON.stringify(await response.json())}`, seconds: (timestamp - begin) / 1000 };
  };
  assert.match((await run({ queued: 14, running: 2 })).result, /^502 .*CLOUD_RUN_EXECUTION_FAILED/, '56 s de fila e 8 s de execução: não expira');
  const slow = await run({ queued: 3, running: 99 });
  assert.match(slow.result, /^504 .*JOB_TIMEOUT/); assert.ok(slow.seconds <= 12 + 10 + 4, `parou aos ${slow.seconds} s`);
  const stuck = await run({ queued: 99, running: 0 });
  assert.match(stuck.result, /^504 .*JOB_QUEUE_TIMEOUT/); assert.equal(stuck.seconds, 60);
});

test('reconciliação em segundo plano registra falha terminal após reinício sem enviar outro job', async () => {
  const ledger = new MemoryLedger(); const objects = new MemoryObjects();
  let clock = Date.now(); let starts = 0;
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects, now: () => new Date(clock), sleep: async () => { clock += 11_000; }, overrideFetch: async (url) => {
    if (String(url).endsWith(':run')) { starts++; return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' }); }
    return Response.json({ done: false });
  } });
  assert.equal((await first.adapter.fetch(formRequest('/chunk'))).status, 504);
  const resumed = makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: async () => Response.json({ done: true, error: { code: 4 } }) });
  await resumed.adapter.reconcileOutstanding();
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'FAILED'); assert.equal(row.metrics.terminalReason, 'OPERATION_ERROR_4');
  assert.equal(starts, 1);
});

test('reconciliação em segundo plano valida saída antes de registrar sucesso', async () => {
  const ledger = new MemoryLedger(); const objects = new MemoryObjects();
  let clock = Date.now(); let outputKey = '';
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects, now: () => new Date(clock), sleep: async () => { clock += 11_000; }, overrideFetch: async (url, init) => {
    if (String(url).endsWith(':run')) {
      const args: string[] = JSON.parse(String(init?.body)).overrides.containerOverrides[0].args;
      outputKey = args[args.indexOf('--output-key') + 1]!;
      return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' });
    }
    return Response.json({ done: false });
  } });
  assert.equal((await first.adapter.fetch(formRequest('/chunk'))).status, 504);
  const body = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  objects.outputs.set(outputKey, { bytes: body, generation: 11, contentType: 'application/json', metadata: {
    'output-sha256': createHash('sha256').update(body).digest('hex'), 'input-sha256': inputHash,
    'document-id': documentId, 'request-id': requestId, 'run-id': requestId, mode: 'chunk-v1', 'image-digest': imageDigest, 'input-generation': '7',
  } });
  const resumed = makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: async (url) => String(url).includes('/operations/')
    ? Response.json({ done: true, response: { name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-1' } })
    : Response.json({ completionTime: '2026-11-30T18:30:00Z', conditions: [{ type: 'Completed', state: 'CONDITION_SUCCEEDED' }] }) });
  await resumed.adapter.reconcileOutstanding();
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'COMPLETED');
  assert.equal(row.metrics.outputSha256, createHash('sha256').update(body).digest('hex'));
});

test('reconciliação não declara falha quando condição terminal é desconhecida', async () => {
  const ledger = new MemoryLedger(); const objects = new MemoryObjects(); let clock = Date.now();
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects, now: () => new Date(clock), sleep: async () => { clock += 11_000; }, overrideFetch: async (url) => String(url).endsWith(':run')
    ? Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' }) : Response.json({ done: false }) });
  assert.equal((await first.adapter.fetch(formRequest('/chunk'))).status, 504);
  const resumed = makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: async (url) => String(url).includes('/operations/')
    ? Response.json({ done: true, response: { name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-1' } })
    : Response.json({ completionTime: '2026-11-30T18:30:00Z', conditions: [] }) });
  await resumed.adapter.reconcileOutstanding();
  assert.equal([...ledger.rows.values()][0]!.status, 'RUNNING');
});

test('reconciliação percorre lotes seguintes mesmo com operações antigas ainda ativas', async () => {
  const ledger = new MemoryLedger(); const seen = new Set<string>();
  for (let i=0; i<51; i++) {
    const id=String(i).padStart(2,'0');
    ledger.rows.set(id, { id, documentId, contentHash: inputHash, configurationHash: 'x', idempotencyKey: id, status: 'RUNNING', startedAt: new Date(), updatedAt: new Date(), metrics: { operationName: `projects/test/operations/${id}` } });
  }
  const { adapter } = makeAdapter({ mode: 'chunk-v1', ledger, overrideFetch: async (url) => { seen.add(String(url)); return Response.json({ done: false }); } });
  for (let i=0; i<6; i++) await adapter.reconcileOutstanding();
  assert.equal(seen.size, 51);
});

test('retoma a mesma operação após interrupção local e aceita saída íntegra sem outro dispatch', async () => {
  const ledger = new MemoryLedger();
  const objects = new MemoryObjects();
  let dispatches = 0;
  let outputKey = '';
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: async (url, init) => {
    if (String(url).endsWith(':run')) {
      dispatches++;
      const args: string[] = JSON.parse(String(init?.body)).overrides.containerOverrides[0].args;
      outputKey = args[args.indexOf('--output-key') + 1]!;
      return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' });
    }
    throw new DOMException('tempo local esgotado', 'TimeoutError');
  } });
  const interrupted = await first.adapter.fetch(formRequest('/chunk'));
  assert.equal(interrupted.status, 504);
  assert.equal([...ledger.rows.values()][0]!.status, 'RUNNING');
  assert.equal(dispatches, 1);
  const body = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  objects.outputs.set(outputKey, { bytes: body, generation: 11, contentType: 'application/json', metadata: {
    'output-sha256': createHash('sha256').update(body).digest('hex'), 'input-sha256': inputHash,
    'document-id': documentId, 'request-id': requestId, 'run-id': requestId, mode: 'chunk-v1',
    'image-digest': imageDigest, 'input-generation': '7',
  } });
  const retry = makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: async (url) => String(url).includes('/operations/')
    ? Response.json({ done: true, response: { name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-1' } })
    : Response.json({ completionTime: '2026-11-30T18:30:00Z', conditions: [{ type: 'Completed', state: 'CONDITION_SUCCEEDED' }] }) });
  const response = await retry.adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 200);
  assert.equal([...ledger.rows.values()][0]!.status, 'COMPLETED');
  assert.equal(dispatches, 1);
});

test('saída existente não mascara falha terminal da operação remota', async () => {
  const ledger = new MemoryLedger(); const objects = new MemoryObjects(); let clock = Date.now(); let outputKey = '';
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects, now: () => new Date(clock), sleep: async () => { clock += 11_000; }, overrideFetch: async (url, init) => {
    if (String(url).endsWith(':run')) { const args: string[] = JSON.parse(String(init?.body)).overrides.containerOverrides[0].args; outputKey = args[args.indexOf('--output-key') + 1]!; return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' }); }
    return Response.json({ done: false });
  } });
  assert.equal((await first.adapter.fetch(formRequest('/chunk'))).status, 504);
  const body = Buffer.from('valid-output');
  objects.outputs.set(outputKey, { bytes: body, generation: 11, contentType: 'application/json', metadata: {
    'output-sha256': createHash('sha256').update(body).digest('hex'), 'input-sha256': inputHash, 'document-id': documentId,
    'request-id': requestId, 'run-id': requestId, mode: 'chunk-v1', 'image-digest': imageDigest, 'input-generation': '7',
  } });
  const retry = makeAdapter({ mode: 'chunk-v1', ledger, objects, overrideFetch: async () => Response.json({ done: true, error: { code: 4 } }) });
  assert.equal((await retry.adapter.fetch(formRequest('/chunk'))).status, 502);
  assert.equal([...ledger.rows.values()][0]!.status, 'FAILED');
});

test('falha terminal remota persiste motivo e horário informados pelo Cloud Run', async () => {
  class RunningLedger extends MemoryLedger {
    override async claim(candidate: CloudRunJobRecord) {
      const record: CloudRunJobRecord = { ...candidate, status: 'RUNNING', metrics: { ...candidate.metrics, operationName: 'projects/test/locations/us-central1/operations/operation-1' } };
      this.rows.set(record.idempotencyKey, record);
      return { owner: false, record };
    }
  }
  const ledger = new RunningLedger();
  const completionTime = '2026-11-30T18:30:00.000Z';
  const { adapter } = makeAdapter({ mode: 'chunk-v1', ledger, overrideFetch: async (url) => String(url).includes('/operations/')
    ? Response.json({ done: true, response: { name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-1' } })
    : Response.json({ completionTime, conditions: [{ type: 'Completed', state: 'CONDITION_FAILED', reason: 'PROGRESS_DEADLINE_EXCEEDED' }] }) });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 502);
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'FAILED');
  assert.equal(row.errorCode, 'CLOUD_RUN_EXECUTION_TIMEOUT');
  assert.equal(row.finishedAt?.toISOString(), completionTime);
  assert.equal(row.metrics.executionName, 'projects/test/locations/us-central1/jobs/parser/executions/execution-1');
});

test('operação encerrada com erro registra código remoto sem expor mensagem', async () => {
  class RunningLedger extends MemoryLedger {
    override async claim(candidate: CloudRunJobRecord) {
      const record: CloudRunJobRecord = { ...candidate, status: 'RUNNING', metrics: { ...candidate.metrics, operationName: 'projects/test/locations/us-central1/operations/operation-1' } };
      this.rows.set(record.idempotencyKey, record);
      return { owner: false, record };
    }
  }
  const ledger = new RunningLedger();
  const { adapter } = makeAdapter({ mode: 'chunk-v1', ledger, overrideFetch: async () => Response.json({ done: true, error: { code: 4, message: 'conteúdo privado' } }) });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 502);
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'FAILED');
  assert.equal(row.metrics.terminalReason, 'OPERATION_ERROR_4');
  assert.ok(row.finishedAt);
  assert.ok(!JSON.stringify(row.metrics).includes('conteúdo privado'));
});

test('falha no upload inicial marca FAILED no ledger e permite retomada imediata sem executar o job', async () => {
  class FailingOnceObjects extends MemoryObjects {
    failNext = true;
    override async putInput(key: string, bytes: Buffer) {
      if (this.failNext) { this.failNext = false; throw new Error('storage indisponível'); }
      return super.putInput(key, bytes);
    }
  }
  const objects = new FailingOnceObjects();
  const ledger = new MemoryLedger();
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects });
  const failed = await first.adapter.fetch(formRequest('/chunk'));
  assert.equal(failed.status, 502);
  assert.equal(first.starts(), 0, 'nenhuma execução do job pode ocorrer sem input');
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'FAILED');
  assert.equal(row.errorCode, 'INPUT_UPLOAD_FAILED');
  const retry = makeAdapter({ mode: 'chunk-v1', ledger, objects });
  const recovered = await retry.adapter.fetch(formRequest('/chunk'));
  assert.equal(recovered.status, 200);
  assert.equal(retry.starts(), 1, 'retomada imediata após FAILED, sem espera de stale');
  assert.equal([...ledger.rows.values()][0]!.status, 'COMPLETED');
});

test('falha de upload de um observador não altera execução remota em andamento', async () => {
  class RunningLedger extends MemoryLedger {
    override async claim(candidate: CloudRunJobRecord) {
      const record: CloudRunJobRecord = { ...candidate, status: 'RUNNING', metrics: { ...candidate.metrics, operationName: 'projects/test/locations/us-central1/operations/operation-1' } };
      this.rows.set(record.idempotencyKey, record);
      return { owner: false, record };
    }
  }
  class UnavailableObjects extends MemoryObjects {
    override async putInput(): Promise<number> { throw new Error('storage indisponível'); }
  }
  const ledger = new RunningLedger();
  const { adapter, starts } = makeAdapter({ mode: 'chunk-v1', ledger, objects: new UnavailableObjects() });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 502);
  assert.equal(starts(), 0);
  assert.equal([...ledger.rows.values()][0]!.status, 'RUNNING');
});

test('usa prefixo privado dedicado nas chaves de GCS quando configurado', async () => {
  const output = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  const { adapter, ledger, objects, starts } = makeAdapter({ mode: 'chunk-v1', outputBody: output, keyPrefix: 'canary-20261130/' });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 200);
  assert.equal(starts(), 1);
  const inputKeys = [...objects.inputs.keys()];
  const outputKeys = [...objects.outputs.keys()];
  assert.equal(inputKeys.length, 1);
  assert.equal(outputKeys.length, 1);
  assert.ok(inputKeys[0]!.startsWith('canary-20261130/inputs/'), inputKeys[0]);
  assert.ok(outputKeys[0]!.startsWith('canary-20261130/outputs/'), outputKeys[0]);
  const metrics = [...ledger.rows.values()][0]!.metrics as { inputKey: string; outputKey: string };
  assert.ok(metrics.inputKey.startsWith('canary-20261130/inputs/'));
  assert.ok(metrics.outputKey.startsWith('canary-20261130/outputs/'));
});

test('retoma após reinício e deduplica chamadas simultâneas pela chave durável', async () => {
  const ledger = new MemoryLedger(); const objects = new MemoryObjects();
  const first = makeAdapter({ mode: 'chunk-v1', ledger, objects });
  const request = formRequest('/chunk');
  const [one, two] = await Promise.all([first.adapter.fetch(request.clone()), first.adapter.fetch(request.clone())]);
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  assert.equal(first.starts(), 1);
  const restarted = makeAdapter({ mode: 'chunk-v1', ledger, objects });
  const afterRestart = await restarted.adapter.fetch(formRequest('/chunk'));
  assert.equal(afterRestart.status, 200);
  assert.equal(restarted.starts(), 0);
});

test('recusa falhas de autorização e PDF acima do limite sem expor token', async () => {
  const denied = makeAdapter({ mode: 'chunk-v1', failRun: true });
  const response = await denied.adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: { code: 'CLOUD_RUN_HTTP_403' } });
  const tooLarge = makeAdapter({ mode: 'chunk-v1' });
  const form = new FormData(); form.append('file', new Blob([Buffer.alloc(50 * 1024 * 1024 + 1, 1)], { type: 'application/pdf' }), 'large.pdf');
  const oversized = await tooLarge.adapter.fetch(new Request('https://parser.test/chunk', { method: 'POST', body: form, headers: { 'X-Document-Id': documentId, 'X-Request-Id': requestId, 'X-Expected-SHA256': inputHash } }));
  assert.equal(oversized.status, 413);
  assert.equal(tooLarge.starts(), 0);
});

test('mantém os content-types dos modos chunk v2 e batch e trata parse como JSON inline', async () => {
  const v2 = makeAdapter({ mode: 'chunk-v2', outputBody: Buffer.from('PK\x03\x04') });
  const v2Response = await v2.adapter.fetch(formRequest('/chunk/v2'));
  assert.equal(v2Response.headers.get('Content-Type'), 'application/vnd.doc-chunker.v2+zip');

  const batch = makeAdapter({ mode: 'batch', outputBody: Buffer.from('{"manifest":{},"artifactChecksum":"x","durationMs":0}') });
  const batchRequest = { documentId, runId, contentHash: inputHash, configurationHash: 'f'.repeat(64), pageStart: 1, pageEnd: 1, profile: {} };
  const batchResponse = await batch.adapter.fetch(formRequest('/knowledge/batch/v1', {}, batchRequest));
  assert.equal(batchResponse.headers.get('Content-Type'), 'application/vnd.knowledge-batch.v1+json');

  const parseOutput = Buffer.from('{"status":"completed","inputSha256":"x","result":{"layout":{"schemaVersion":"docling-layout-v1","pages":[]}}}');
  const parse = makeAdapter({ mode: 'parse', outputBody: parseOutput });
  const parseResponse = await parse.adapter.fetch(formRequest('/v1/parse'));
  assert.equal(parseResponse.headers.get('Content-Type'), 'application/json');
});

test('valida resultado da imagem Job existente por fingerprint quando metadados explícitos não existem', async () => {
  const output = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  const { adapter, logs } = makeAdapter({ mode: 'chunk-v1', outputBody: output, legacyOutput: true });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 200, `${JSON.stringify(await response.clone().json())} ${JSON.stringify(logs)}`);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), output);
});

test('rejeita resultado legado cujo fingerprint não corresponde à requisição', async () => {
  const { adapter } = makeAdapter({ mode: 'chunk-v1', legacyOutput: true, badLegacyFingerprint: true });
  const response = await adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: { code: 'OUTPUT_IDENTITY_MISMATCH' } });
});

test('POST aceito com resposta perdida é promovido a RUNNING por correlação remota sem novo dispatch', async () => {
  const ledger = new MemoryLedger();
  const objects = new MemoryObjects();
  const output = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  let clock = new Date('2026-11-30T12:00:00Z');
  const first = makeAdapter({ mode: 'chunk-v1', outputBody: output, ledger, objects, lostRun: 'accepted-response-lost', recovery: { minAgeMs: 0, maxAgeMs: 60_000 }, now: () => clock });
  const firstResponse = await first.adapter.fetch(formRequest('/chunk'));
  assert.equal(firstResponse.status, 502);
  assert.equal(first.starts(), 1, 'o dispatch foi aceito exatamente uma vez');
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.status, 'SUBMITTING');
  assert.equal(row.metrics.submissionUncertain, true);

  // Nova tentativa (outro processo): sem reivindicar o envio, correlaciona pela
  // chave JOB_DOCUMENT_ID/JOB_REQUEST_ID no template da execução listada.
  clock = new Date('2026-11-30T12:01:00Z');
  const second = makeAdapter({ mode: 'chunk-v1', outputBody: output, ledger, objects, recovery: { minAgeMs: 0, maxAgeMs: 60_000 }, now: () => clock, executions: first.dispatched() });
  const secondResponse = await second.adapter.fetch(formRequest('/chunk'));
  assert.equal(secondResponse.status, 200, `${JSON.stringify(await secondResponse.clone().json())} ${JSON.stringify(second.logs)}`);
  assert.deepEqual(Buffer.from(await secondResponse.arrayBuffer()), output);
  assert.equal(second.starts(), 0, 'nenhum segundo dispatch aconteceu');
  assert.equal(first.starts() + second.starts(), 1, 'execução total permanece uma');
  const recovered = [...ledger.rows.values()][0]!;
  assert.equal(recovered.status, 'COMPLETED');
  assert.equal(recovered.metrics.correlationRecovered, true);
  assert.equal(recovered.metrics.executionName, 'projects/test/locations/us-central1/jobs/parser/executions/execution-lost-1');
  assert.ok(second.logs.some((entry) => entry.request_id === requestId), 'a recuperação é registrada sem conteúdo do documento');
});

test('reconciliação em segundo plano promove envio incerto pela correlação remota sem despachar', async () => {
  const ledger = new MemoryLedger();
  const objects = new MemoryObjects();
  const output = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  let clock = new Date('2026-11-30T12:00:00Z');
  const first = makeAdapter({ mode: 'chunk-v1', outputBody: output, ledger, objects, lostRun: 'accepted-response-lost', recovery: { minAgeMs: 60_000, maxAgeMs: 600_000 }, now: () => clock });
  await first.adapter.fetch(formRequest('/chunk'));
  assert.equal(first.starts(), 1);

  // Reinício do worker: a reconciliação lista execuções do job, casa pela chave
  // e promove o registro a RUNNING com a execução — nada é reenviado.
  clock = new Date('2026-11-30T12:05:00Z');
  const second = makeAdapter({ mode: 'chunk-v1', outputBody: output, ledger, objects, recovery: { minAgeMs: 60_000, maxAgeMs: 600_000 }, now: () => clock, executions: first.dispatched() });
  await second.adapter.reconcileOutstanding();
  const promoted = [...ledger.rows.values()][0]!;
  assert.equal(promoted.status, 'RUNNING');
  assert.equal(promoted.metrics.executionName, 'projects/test/locations/us-central1/jobs/parser/executions/execution-lost-1');
  assert.equal(promoted.metrics.inputGeneration, 7, 'a geração de entrada é recuperada dos args da execução');
  assert.equal(second.starts(), 0);

  clock = new Date('2026-11-30T12:06:00Z');
  const response = await second.adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 200, `${JSON.stringify(await response.clone().json())} ${JSON.stringify(second.logs)}`);
  assert.equal([...ledger.rows.values()][0]!.status, 'COMPLETED');
  assert.equal(first.starts() + second.starts(), 1, 'nenhuma execução duplicada em nenhum momento');
});

test('queda antes do POST vira falha de envio após o limiar e o retry executa o job exatamente uma vez', async () => {
  const ledger = new MemoryLedger();
  const objects = new MemoryObjects();
  const output = Buffer.from(JSON.stringify({ schema_version: 'doc-chunker/v1', request_id: requestId, status: 'completed', doc_hash: inputHash }));
  let clock = new Date('2026-11-30T12:00:00Z');
  const first = makeAdapter({ mode: 'chunk-v1', outputBody: output, ledger, objects, lostRun: 'network-error', recovery: { minAgeMs: 60_000, maxAgeMs: 600_000 }, now: () => clock });
  const firstResponse = await first.adapter.fetch(formRequest('/chunk'));
  assert.equal(firstResponse.status, 502);
  assert.equal(first.starts(), 0, 'o POST nunca chegou ao Cloud Run');
  const uncertain = [...ledger.rows.values()][0]!;
  assert.equal(uncertain.status, 'SUBMITTING');

  // Nenhuma execução casa com a chave: após a idade máxima, falha de envio.
  clock = new Date('2026-11-30T12:12:00Z');
  const second = makeAdapter({ mode: 'chunk-v1', outputBody: output, ledger, objects, recovery: { minAgeMs: 60_000, maxAgeMs: 600_000 }, now: () => clock });
  await second.adapter.reconcileOutstanding();
  const failed = [...ledger.rows.values()][0]!;
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.errorCode, 'SUBMISSION_LOST');
  assert.equal(second.starts(), 0, 'a reconciliação não despacha nada');

  // A nova tentativa reclama o FAILED e executa o job uma única vez.
  clock = new Date('2026-11-30T12:13:00Z');
  const response = await second.adapter.fetch(formRequest('/chunk'));
  assert.equal(response.status, 200, `${JSON.stringify(await response.clone().json())} ${JSON.stringify(second.logs)}`);
  assert.equal(second.starts(), 1);
  assert.equal(second.dispatched().length, 1, 'exatamente uma execução existiu no Cloud Run');
  assert.equal([...ledger.rows.values()][0]!.status, 'COMPLETED');
});

test('GCS Node mantém generation e precondições no emulador local', { skip: process.env.RUN_LOCAL_GCS_EMULATOR_TEST !== '1' }, async () => {
  const endpoint = new URL(process.env.STORAGE_EMULATOR_HOST ?? '');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(endpoint.hostname), 'emulador precisa estar em loopback');
  const { Storage } = await import('@google-cloud/storage');
  const storage = new Storage({ projectId: process.env.GOOGLE_CLOUD_PROJECT ?? 'parser-local-test' });
  const bucketName = `parser-node-test-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const [bucket] = await storage.createBucket(bucketName);
  const store = new GcsCloudRunJobObjectStore(bucketName, bucketName);
  const input = Buffer.from('%PDF-1.4 synthetic');
  try {
    const firstGeneration = await store.putInput('inputs/test.pdf', input, { 'input-sha256': inputHash });
    const reusedGeneration = await store.putInput('inputs/test.pdf', input, { 'input-sha256': inputHash });
    assert.equal(reusedGeneration, firstGeneration);
    await assert.rejects(store.putInput('inputs/test.pdf', Buffer.from('%PDF-conflict'), { 'input-sha256': 'different' }), /INPUT_OBJECT_CONFLICT/);
    const result = Buffer.from('synthetic parser output');
    const outputSha = createHash('sha256').update(result).digest('hex');
    await bucket.file('outputs/result.json').save(result, {
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: { contentType: 'application/json', metadata: { 'output-sha256': outputSha } },
    });
    const downloaded = await store.getOutput('outputs/result.json', 1024);
    assert.ok(downloaded);
    assert.equal(downloaded.generation > 0, true);
    assert.equal(downloaded.metadata['output-sha256'], outputSha);
    assert.deepEqual(downloaded.bytes, result);
  } finally {
    const [files] = await bucket.getFiles();
    await Promise.all(files.map((file) => file.delete().catch(() => undefined)));
    await bucket.delete();
  }
});

test('mesma falha terminal na reexecução sinaliza falha repetida; 1ª falha e falha diferente não sinalizam', async () => {
  const { REPEATED_FAILURE_HEADER, markRepeatedFailure } = await import('../repeated-failure.js');
  const { DocChunkerClientError } = await import('../../doc-chunker/doc-chunker.client.js');
  const { isPermanentDocumentError } = await import('../../../../core/tasks/permanent-errors.js');
  let runs = 0;
  const reasons: Array<string | undefined> = [];
  const overrideFetch: typeof fetch = async (url) => {
    const href = String(url);
    if (href.endsWith(':run')) { runs += 1; return Response.json({ name: 'projects/test/locations/us-central1/operations/operation-1' }); }
    if (href.endsWith('/operations/operation-1')) return Response.json({ done: true, response: { name: 'projects/test/locations/us-central1/jobs/parser/executions/execution-1' } });
    if (href.endsWith('/executions/execution-1')) {
      const executionReason = reasons[runs - 1];
      return Response.json({ completionTime: '2026-12-09T12:00:00Z', conditions: [{ type: 'Completed', state: 'CONDITION_FAILED', ...(executionReason ? { executionReason } : {}) }] });
    }
    throw new Error(`Unexpected URL ${href}`);
  };
  const { adapter, ledger } = makeAdapter({ mode: 'chunk-v1', overrideFetch });
  reasons.push(undefined, undefined, 'CANCELLED', undefined);

  const first = await adapter.fetch(formRequest('/chunk'));
  assert.equal(first.status, 502);
  assert.deepEqual(await first.json(), { error: { code: 'CLOUD_RUN_EXECUTION_FAILED' } });
  assert.equal(first.headers.get(REPEATED_FAILURE_HEADER), null, '1ª falha pode ser de infra: sem sinal');
  assert.equal([...ledger.rows.values()][0]?.status, 'FAILED');

  const second = await adapter.fetch(formRequest('/chunk'));
  assert.equal(runs, 2, 'a nova tentativa reexecuta o job (o ledger reabre FAILED)');
  assert.deepEqual(await second.clone().json(), { error: { code: 'CLOUD_RUN_EXECUTION_FAILED' } });
  assert.equal(second.headers.get(REPEATED_FAILURE_HEADER), 'true');
  const error = markRepeatedFailure(new DocChunkerClientError('CLOUD_RUN_EXECUTION_FAILED', 'O Doc-chunker recusou a solicitação.', second.status), second);
  assert.equal(isPermanentDocumentError(error), true);
  assert.equal(isPermanentDocumentError(new Error('embrulhado', { cause: error })), true, 'reconhecido na cadeia de cause');

  const third = await adapter.fetch(formRequest('/chunk'));
  assert.deepEqual(await third.json(), { error: { code: 'CLOUD_RUN_EXECUTION_CANCELLED' } });
  assert.equal(third.headers.get(REPEATED_FAILURE_HEADER), null, 'código diferente do anterior: sem sinal');
  const fourth = await adapter.fetch(formRequest('/chunk'));
  assert.equal(fourth.headers.get(REPEATED_FAILURE_HEADER), null, 'anterior foi CANCELLED, não a mesma falha');
  assert.equal(isPermanentDocumentError(markRepeatedFailure(new DocChunkerClientError('CLOUD_RUN_EXECUTION_FAILED', 'x', 502), first)), false);
});


// ---- Livro grande: original por referência (bucket de originais), inspeção leve e código específico do job ----
const originalsBucket = 'mm-originals-test';
const sourceRef = (overrides: Record<string, unknown> = {}) => ({
  version: 'document-original-ref/v1', provider: 'gcs', bucket: originalsBucket,
  objectKey: `originals/t/${documentId}/f0f0f0f0-0000-4000-8000-000000000000.pdf`,
  generation: '7', sizeBytes: 119_025_823, sha256: inputHash, ...overrides,
});
function sourceRequest(path: string, source: Record<string, unknown>, options: { withFile?: boolean; requestBody?: Record<string, unknown> } = {}) {
  const form = new FormData();
  form.append('source', JSON.stringify(source));
  if (options.withFile) form.append('file', new Blob([inputBytes], { type: 'application/pdf' }), 'synthetic.pdf');
  if (options.requestBody) form.append('request', JSON.stringify(options.requestBody));
  return new Request(`https://parser.test${path}`, { method: 'POST', body: form, headers: { 'X-Document-Id': documentId, 'X-Request-Id': requestId, 'X-Expected-SHA256': inputHash } });
}
const envOf = (execution: { template: { containers: Array<{ env: Array<{ name: string; value: unknown }> }> } }) =>
  Object.fromEntries(execution.template.containers[0]!.env.map(({ name, value }) => [name, value]));

test('livro grande: inspeção lê o original por referência, sem copiar o PDF para o bucket de entrada', async () => {
  const inspect = Buffer.from(JSON.stringify({ schemaVersion: 'knowledge-inspect-v1', contentHash: inputHash, sizeBytes: 119_025_823, pageCount: 1, pages: [{ pageNumber: 1, widthPoints: 595, heightPoints: 842, nativeCharacterCount: 0 }] }));
  const { adapter, objects, starts, dispatched, ledger } = makeAdapter({ mode: 'inspect', outputBody: inspect, sourceBucket: originalsBucket, maxSourceBytes: 600 * 1024 * 1024 });
  const response = await adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef()));
  assert.equal(response.status, 200, JSON.stringify(await response.clone().text()));
  assert.equal(response.headers.get('Content-Type'), 'application/vnd.knowledge-inspect.v1+json');
  assert.equal(objects.inputs.size, 0, 'nenhum byte copiado para o bucket de entrada');
  assert.equal(starts(), 1);
  const env = envOf(dispatched()[0]!);
  assert.equal(env.JOB_SOURCE_BUCKET, originalsBucket);
  assert.equal(env.JOB_MAX_INPUT_BYTES, String(600 * 1024 * 1024));
  const args = dispatched()[0]!.template.containers[0]!.args;
  assert.equal(args[args.indexOf('--input-key') + 1], sourceRef().objectKey);
  assert.equal(args[args.indexOf('--input-generation') + 1], '7');
  assert.equal([...ledger.rows.values()][0]!.metrics.sourceBucket, originalsBucket);
});

test('livro grande: original de outro bucket é recusado antes de iniciar o job', async () => {
  const { adapter, starts } = makeAdapter({ mode: 'inspect', sourceBucket: originalsBucket });
  const response = await adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef({ bucket: 'bucket-de-outra-pessoa' })));
  assert.equal(response.status, 403);
  assert.equal((await response.json() as { error: { code: string } }).error.code, 'SOURCE_NOT_ALLOWED');
  assert.equal(starts(), 0);
});

test('livro grande: sem bucket de originais configurado, nenhuma referência é aceita', async () => {
  const { adapter, starts } = makeAdapter({ mode: 'inspect' });
  const response = await adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef()));
  assert.equal(response.status, 403);
  assert.equal(starts(), 0);
});

test('livro grande: original acima do limite configurado é recusado com INPUT_TOO_LARGE', async () => {
  const { adapter, starts } = makeAdapter({ mode: 'inspect', sourceBucket: originalsBucket, maxSourceBytes: 100 * 1024 * 1024 });
  const response = await adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef()));
  assert.equal(response.status, 413);
  assert.equal((await response.json() as { error: { code: string } }).error.code, 'INPUT_TOO_LARGE');
  assert.equal(starts(), 0);
});

test('livro grande: referência com caminho inseguro ou arquivo junto é recusada', async () => {
  const { adapter, starts } = makeAdapter({ mode: 'inspect', sourceBucket: originalsBucket });
  const traversal = await adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef({ objectKey: 'originals/../segredo.pdf' })));
  assert.equal(traversal.status, 400);
  const both = await adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef(), { withFile: true }));
  assert.equal(both.status, 400);
  assert.equal(starts(), 0);
});

test('livro grande: falha do job usa o código específico gravado pelo job (ex.: falta de memória)', async () => {
  class MarkerObjects extends MemoryObjects {
    override async getOutput() { return null; }
    async getErrorMarker() { return { errorCode: 'BATCH_OUT_OF_MEMORY' }; }
  }
  const objects = new MarkerObjects();
  const ledger = new MemoryLedger();
  const requestBody = { documentId, runId, contentHash: inputHash, configurationHash: 'b'.repeat(64), pageStart: 1, pageEnd: 10, profile: {} };
  const { adapter } = makeAdapter({ mode: 'batch', sourceBucket: originalsBucket, maxSourceBytes: 600 * 1024 * 1024, executionFails: true, objects, ledger });
  const response = await adapter.fetch(sourceRequest('/knowledge/batch/v1', sourceRef(), { requestBody }));
  assert.equal(response.status, 502);
  assert.equal((await response.json() as { error: { code: string } }).error.code, 'BATCH_OUT_OF_MEMORY');
  const row = [...ledger.rows.values()][0]!;
  assert.equal(row.metrics.errorCode, 'BATCH_OUT_OF_MEMORY');
  assert.equal(row.metrics.cloudRunErrorCode, 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE');
});

test('consulta com falha passageira (503, rede) não derruba o job; falha contínua ou recusa, sim', async () => {
  const inspect = Buffer.from('{}');
  const run = async (fail: (call: number) => Response | Error | null) => {
    const base = makeAdapter({ mode: 'inspect', outputBody: inspect, sourceBucket: originalsBucket, maxSourceBytes: 600 * 1024 * 1024 });
    const inner = (base.adapter as unknown as { options: { fetchImpl: typeof fetch }; fetchImpl: typeof fetch });
    const real = inner.fetchImpl; let polls = 0;
    inner.fetchImpl = async (url, init) => {
      if (String(url).endsWith('/operations/operation-1') || String(url).endsWith('/executions/execution-1')) { const failure = fail(++polls); if (failure instanceof Error) throw failure; if (failure) return failure; }
      return real(url, init);
    };
    const response = await base.adapter.fetch(sourceRequest('/knowledge/inspect/v1', sourceRef()));
    return { status: response.status, body: await response.text(), polls, starts: base.starts() };
  };
  const recovered = await run((call) => (call === 1 ? new Response('x', { status: 503 }) : call === 3 ? new TypeError('rede') : null));
  assert.equal(recovered.status, 200, recovered.body); assert.equal(recovered.starts, 1);
  const down = await run(() => new Response('x', { status: 503 }));
  assert.equal(down.status, 502); assert.equal(down.polls, 10);
  const denied = await run(() => new Response('x', { status: 403 }));
  assert.equal(denied.status, 502); assert.equal(denied.polls, 1);
});

test('nuvem recusa o disparo: 429 dispara de novo na entrega seguinte; 503 sem job correspondente não conta como falha do lote', async () => {
  const requestBody = { documentId, runId, contentHash: inputHash, configurationHash: 'b'.repeat(64), pageStart: 1, pageEnd: 10, profile: {} };
  for (const status of [429, 503]) {
    let clock = Date.parse('2026-12-25T00:00:00Z'); let refuse = 1; let dispatches = 0;
    const base = makeAdapter({ mode: 'batch', sourceBucket: originalsBucket, maxSourceBytes: 600 * 1024 * 1024, now: () => new Date(clock), sleep: async (ms) => { clock += Math.max(ms, 1_000); }, recovery: { minAgeMs: 1_000, maxAgeMs: 5_000 } });
    const inner = base.adapter as unknown as { fetchImpl: typeof fetch }; const real = inner.fetchImpl;
    inner.fetchImpl = async (url, init) => { if (String(url).endsWith(':run')) { dispatches += 1; if (refuse-- > 0) return new Response('x', { status }); } return real(url, init); };
    const codes: string[] = [];
    for (let delivery = 0; delivery < 3; delivery += 1) {
      const response = await base.adapter.fetch(sourceRequest('/knowledge/batch/v1', sourceRef(), { requestBody }));
      if (response.status === 200) { codes.push('ok'); break; }
      codes.push((await response.json() as { error: { code: string } }).error.code); clock += 60_000;
    }
    assert.deepEqual(codes, status === 429 ? ['CLOUD_RUN_HTTP_429', 'ok'] : ['CLOUD_RUN_HTTP_503', 'SUBMISSION_LOST', 'ok']);
    assert.equal(dispatches, 2);
  }
});
