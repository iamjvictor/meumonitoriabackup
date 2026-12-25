import { createHash, randomUUID } from 'node:crypto';
import { REPEATED_FAILURE_HEADER } from './repeated-failure.js';
import { GoogleAuth } from 'google-auth-library';
import { Storage } from '@google-cloud/storage';

import { DOCUMENT_UPLOAD_MAX_BYTES } from '../../../config/document-upload-limits.js';

const MAX_INPUT_BYTES = DOCUMENT_UPLOAD_MAX_BYTES;
const MAX_CHUNK_OUTPUT_BYTES = 20 * 1024 * 1024;
const MAX_GENERAL_OUTPUT_BYTES = 64 * 1024 * 1024;
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export type CloudRunJobMode = 'chunk-v1' | 'chunk-v2' | 'parse' | 'batch' | 'inspect';

/** Original lido pelo job direto do bucket de originais (sem bytes no worker). */
export type CloudRunJobSource = { bucket: string; objectKey: string; generation: number; sizeBytes: number; sha256: string };

/** Códigos específicos que o job grava em `<outputKey>.error`; refinam a falha terminal genérica do Cloud Run. */
const JOB_ERROR_MARKER_CODES = new Set([
  'BATCH_TIMEOUT', 'BATCH_PROCESS_KILLED', 'BATCH_OUT_OF_MEMORY', 'BATCH_PROCESS_FAILED',
  'OUTPUT_TOO_LARGE', 'INPUT_HASH_MISMATCH', 'INPUT_TOO_LARGE', 'INVALID_PDF',
]);

export type CloudRunJobRecord = {
  id: string;
  documentId: string;
  contentHash: string;
  configurationHash: string;
  idempotencyKey: string;
  status: 'SUBMITTING' | 'RUNNING' | 'COMPLETED' | 'FAILED';
  startedAt: Date;
  updatedAt: Date;
  finishedAt?: Date;
  errorCode?: string;
  metrics: Record<string, unknown>;
};

export interface CloudRunJobLedger {
  claim(record: CloudRunJobRecord, staleBefore: Date): Promise<{ owner: boolean; record: CloudRunJobRecord }>;
  find(idempotencyKey: string): Promise<CloudRunJobRecord | null>;
  update(id: string, patch: Partial<CloudRunJobRecord>): Promise<void>;
  listRunning(limit: number, afterId?: string): Promise<CloudRunJobRecord[]>;
  listSubmittingUncertain(limit: number, afterId?: string): Promise<CloudRunJobRecord[]>;
  updateRunning(id: string, expectedUpdatedAt: Date, patch: Partial<CloudRunJobRecord>): Promise<boolean>;
  updateSubmitting(id: string, expectedUpdatedAt: Date, patch: Partial<CloudRunJobRecord>): Promise<boolean>;
}

export interface CloudRunJobObjectStore {
  putInput(key: string, bytes: Buffer, metadata: Record<string, string>): Promise<number>;
  getOutput(key: string, maxBytes: number): Promise<{ bytes: Buffer; generation: number; contentType: string; metadata: Record<string, string> } | null>;
  /** Lê o marcador de erro que o job grava ao falhar (`<outputKey>.error`); opcional. */
  getErrorMarker?(key: string): Promise<{ errorCode: string } | null>;
}

export type CloudRunJobFetchOptions = {
  project: string;
  region: string;
  job: string;
  inputBucket: string;
  outputBucket: string;
  imageDigest: string;
  enableOcr: boolean;
  pollIntervalMs: number;
  timeoutMs: number;
  /** Espera máxima por vaga na região, fora do prazo do job (padrão 0). */
  queueWaitMs?: number;
  /** Prefixo privado opcional (com barra final) para as chaves de objetos GCS; vazio mantém inputs//outputs/. */
  keyPrefix?: string;
  /** Bucket de originais que o job pode ler por referência; sem ele, referências são recusadas. */
  sourceBucket?: string;
  /** Teto de tamanho do original por referência (repasse ao job em JOB_MAX_INPUT_BYTES). */
  maxSourceBytes?: number;
  /** Idade mínima de um envio incerto antes de tentar correlação remota (padrão 120 s). */
  submissionRecoveryMinAgeMs?: number;
  /** Idade máxima de um envio incerto sem correspondência antes de marcar falha de envio (padrão 600 s). */
  submissionRecoveryMaxAgeMs?: number;
  ledger: CloudRunJobLedger;
  objectStore?: CloudRunJobObjectStore;
  auth?: Pick<GoogleAuth, 'getClient'>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: (event: string, fields: Record<string, unknown>) => void;
};

/** Fetch-compatible bridge: existing worker clients keep their HTTP contracts while
 * their requests are executed by a private GCS-backed Cloud Run Job. */
export class CloudRunJobFetchAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly auth: Pick<GoogleAuth, 'getClient'>;
  private readonly objectStore: CloudRunJobObjectStore;
  private readonly now: () => Date;
  private readonly sleep: NonNullable<CloudRunJobFetchOptions['sleep']>;
  private readonly submissionRecoveryMinAgeMs: number;
  private readonly submissionRecoveryMaxAgeMs: number;
  private reconcileCursor?: string;

  constructor(private readonly options: CloudRunJobFetchOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.auth = options.auth ?? new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
    this.objectStore = options.objectStore ?? new GcsCloudRunJobObjectStore(options.inputBucket, options.outputBucket);
    this.now = options.now ?? (() => new Date());
    this.sleep = options.sleep ?? abortableSleep;
    this.submissionRecoveryMinAgeMs = Math.max(0, options.submissionRecoveryMinAgeMs ?? 120_000);
    this.submissionRecoveryMaxAgeMs = Math.max(this.submissionRecoveryMinAgeMs, options.submissionRecoveryMaxAgeMs ?? 600_000);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(url).pathname;
    const sourceRequest = input instanceof Request ? input : undefined;
    const method = (init?.method ?? sourceRequest?.method)?.toUpperCase();
    if (method !== 'POST' || !isJobPath(pathname)) {
      return this.fetchImpl(input, init);
    }
    const request = sourceRequest?.clone() ?? new Request(url, {
      method,
      headers: init?.headers,
      body: init?.body as BodyInit | null | undefined,
      signal: init?.signal,
    });
    try {
      const { mode, documentId, requestId, expectedSha256, fileBytes, batchRequest, source } = await parseRequest(request, pathname, this.options);
      const result = await this.execute({ mode, documentId, requestId, expectedSha256, fileBytes, batchRequest, source, signal: init?.signal ?? sourceRequest?.signal });
      return new Response(new Uint8Array(result.bytes), {
        status: 200,
        headers: {
          'Content-Type': result.contentType,
          'X-Request-Id': requestId,
          'Content-Length': String(result.bytes.length),
        },
      });
    } catch (error) {
      const timeout = error instanceof DOMException && error.name === 'TimeoutError';
      const aborted = error instanceof DOMException && error.name === 'AbortError';
      const code = error instanceof CloudRunJobError ? error.code : timeout ? 'JOB_TIMEOUT' : aborted ? 'REQUEST_ABORTED' : 'CLOUD_RUN_JOB_FAILED';
      const status = error instanceof CloudRunJobError ? error.statusCode : timeout ? 504 : aborted ? 499 : 502;
      const repeated = error instanceof CloudRunJobError && error.repeatedTerminalFailure;
      this.options.logger?.('document_parser.cloud_run_job.failed', { error_code: code, status_code: status, repeated_terminal_failure: repeated });
      return Response.json({ error: { code } }, { status, headers: repeated ? { [REPEATED_FAILURE_HEADER]: 'true' } : undefined });
    }
  };

  /** Reconcile known remote operations after a worker restart without submitting work. */
  async reconcileOutstanding() {
    const records = await this.options.ledger.listRunning(10, this.reconcileCursor);
    this.reconcileCursor = records.length === 10 ? records[records.length - 1]?.id : undefined;
    for (const record of records) {
      const operationName = record.metrics.operationName;
      if (typeof operationName !== 'string' || !operationName.startsWith('projects/')) continue;
      try {
        const token = await this.accessToken();
        const response = await this.fetchImpl(`https://run.googleapis.com/v2/${operationName}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
        if (!response.ok) continue;
        const operation = await response.json() as Record<string, unknown>;
        if (operation.done !== true) continue;
        if (operation.error) {
          const details = typeof operation.error === 'object' && operation.error !== null ? operation.error as Record<string, unknown> : {};
          const reason = typeof details.code === 'number' && Number.isInteger(details.code) ? `OPERATION_ERROR_${details.code}` : 'OPERATION_ERROR_UNKNOWN';
          await this.options.ledger.updateRunning(record.id, record.updatedAt, { status: 'FAILED', updatedAt: this.now(), finishedAt: this.now(), errorCode: 'CLOUD_RUN_EXECUTION_FAILED', metrics: { ...record.metrics, terminalReason: reason, errorCode: 'CLOUD_RUN_EXECUTION_FAILED' } });
          continue;
        }
        const responseObject = operation.response && typeof operation.response === 'object' ? operation.response as Record<string, unknown> : {};
        const executionName = responseObject.name;
        if (typeof executionName !== 'string' || !executionName.startsWith('projects/')) continue;
        const executionResponse = await this.fetchImpl(`https://run.googleapis.com/v2/${executionName}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
        if (!executionResponse.ok) continue;
        const execution = await executionResponse.json() as { completionTime?: unknown; conditions?: Array<{ type?: unknown; state?: unknown; reason?: unknown; executionReason?: unknown }> };
        if (typeof execution.completionTime !== 'string') continue;
        const completed = execution.conditions?.find((condition) => condition.type === 'Completed');
        if (completed?.state !== 'CONDITION_SUCCEEDED' && completed?.state !== 'CONDITION_FAILED') continue;
        const parsedTime = new Date(execution.completionTime);
        const finishedAt = Number.isNaN(parsedTime.getTime()) ? this.now() : parsedTime;
        if (completed?.state !== 'CONDITION_SUCCEEDED') {
          const reason = typeof completed?.executionReason === 'string' ? completed.executionReason : typeof completed?.reason === 'string' ? completed.reason : 'UNKNOWN';
          const code = completed?.reason === 'PROGRESS_DEADLINE_EXCEEDED' ? 'CLOUD_RUN_EXECUTION_TIMEOUT' : completed?.executionReason === 'NON_ZERO_EXIT_CODE' ? 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE' : completed?.executionReason === 'CANCELLED' ? 'CLOUD_RUN_EXECUTION_CANCELLED' : 'CLOUD_RUN_EXECUTION_FAILED';
          await this.options.ledger.updateRunning(record.id, record.updatedAt, { status: 'FAILED', updatedAt: this.now(), finishedAt, errorCode: code, metrics: { ...record.metrics, executionName, terminalReason: reason, errorCode: code } });
          continue;
        }
        const { mode, requestId, inputKey, outputKey, inputGeneration } = record.metrics;
        if (!['parse', 'chunk-v1', 'chunk-v2', 'batch', 'inspect'].includes(String(mode)) || typeof requestId !== 'string' || typeof inputKey !== 'string' || typeof outputKey !== 'string' || typeof inputGeneration !== 'number') continue;
        const batchRequest = record.metrics.batchRequest && typeof record.metrics.batchRequest === 'object' && !Array.isArray(record.metrics.batchRequest) ? record.metrics.batchRequest as Record<string, unknown> : undefined;
        if (mode === 'batch' && !batchRequest) continue;
        const digest = typeof record.metrics.imageDigest === 'string' ? record.metrics.imageDigest : this.options.imageDigest;
        const ocr = typeof record.metrics.enableOcr === 'boolean' ? record.metrics.enableOcr : this.options.enableOcr;
        const configHash = sha256(Buffer.from(stableJson({ mode, batchRequest: batchRequest ?? null, imageDigest: digest, enableOcr: ocr })));
        if (record.configurationHash !== configHash) continue;
        const output = await this.objectStore.getOutput(outputKey, outputLimit(mode as CloudRunJobMode));
        if (!output) continue;
        verifyOutput(output, { mode: mode as CloudRunJobMode, documentId: record.documentId, requestId, expectedSha256: record.contentHash, inputKey, batchRequest }, digest, ocr, inputGeneration);
        await this.options.ledger.updateRunning(record.id, record.updatedAt, { status: 'COMPLETED', updatedAt: this.now(), finishedAt, metrics: { ...record.metrics, executionName, outputGeneration: output.generation, outputSha256: sha256(output.bytes) } });
      } catch {
        this.options.logger?.('document_parser.cloud_run_job.reconcile_deferred', { document_id: record.documentId });
      }
    }
    // Submissions whose POST response was lost stay SUBMITTING with the
    // uncertainty marker: recover them by remote correlation instead of a
    // second dispatch, or close them as a send failure after the max age.
    const uncertain = await this.options.ledger.listSubmittingUncertain(10);
    for (const record of uncertain) {
      try {
        await this.recoverUncertainSubmission(record);
      } catch {
        this.options.logger?.('document_parser.cloud_run_job.reconcile_deferred', { document_id: record.documentId });
      }
    }
  }

  private async execute(input: Parameters<CloudRunJobFetchAdapter['executeOnce']>[1]) {
    const run: { previousFailureCode?: string } = {};
    try {
      return await this.executeOnce(run, input);
    } catch (error) {
      if (error instanceof CloudRunJobError && run.previousFailureCode === error.code && REPEATABLE_TERMINAL_CODES.has(error.code)) {
        error.repeatedTerminalFailure = true;
      }
      throw error;
    }
  }

  private async executeOnce(run: { previousFailureCode?: string }, input: {
    mode: CloudRunJobMode; documentId: string; requestId: string; expectedSha256: string;
    fileBytes?: Buffer; batchRequest?: Record<string, unknown>; source?: CloudRunJobSource; signal?: AbortSignal;
  }) {
    if (!input.source) {
      if (!input.fileBytes || input.fileBytes.length === 0 || input.fileBytes.length > MAX_INPUT_BYTES) throw new CloudRunJobError('INPUT_TOO_LARGE', 413);
      if (sha256(input.fileBytes) !== input.expectedSha256) throw new CloudRunJobError('INPUT_HASH_MISMATCH', 400);
      if (!input.fileBytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new CloudRunJobError('INVALID_PDF', 400);
    }

    const identity = {
      // Só entra na identidade quando há referência: chaves do caminho antigo não mudam.
      ...(input.source ? { source: { bucket: input.source.bucket, objectKey: input.source.objectKey, generation: input.source.generation } } : {}),
      mode: input.mode,
      documentId: input.documentId,
      requestId: input.requestId,
      sha256: input.expectedSha256,
      batchRequest: input.batchRequest ?? null,
      imageDigest: this.options.imageDigest,
      enableOcr: this.options.enableOcr,
    };
    const idempotencyKey = sha256(Buffer.from(stableJson(identity)));
    const keyPrefix = this.options.keyPrefix && this.options.keyPrefix.length > 0 ? `${this.options.keyPrefix.replace(/\/+$/, '')}/` : '';
    const inputKey = input.source ? input.source.objectKey : `${keyPrefix}inputs/${idempotencyKey}.pdf`;
    const outputKey = `${keyPrefix}outputs/${idempotencyKey}.bin`;
    const contentHash = input.expectedSha256;
    const configHash = sha256(Buffer.from(stableJson({ mode: input.mode, batchRequest: input.batchRequest ?? null, imageDigest: this.options.imageDigest, enableOcr: this.options.enableOcr })));
    const createdAt = this.now();
    const candidate: CloudRunJobRecord = {
      id: randomUUID(), documentId: input.documentId, contentHash, configurationHash: configHash,
      idempotencyKey, status: 'SUBMITTING', startedAt: createdAt, updatedAt: createdAt,
      metrics: { mode: input.mode, requestId: input.requestId, inputKey, outputKey, outputBucket: this.options.outputBucket, batchRequest: input.batchRequest ?? null, imageDigest: this.options.imageDigest, enableOcr: this.options.enableOcr, ...(input.source ? { sourceBucket: input.source.bucket, inputGeneration: input.source.generation } : {}) },
    };
    const deadline: JobDeadline = { at: createdAt.getTime() + this.options.timeoutMs, queueEnd: createdAt.getTime() + (this.options.queueWaitMs ?? 0) };
    const staleBefore = new Date(createdAt.getTime() - Math.max(90_000, this.options.pollIntervalMs * 4));
    // Falha terminal da execução anterior (antes do novo claim, que limpa o registro): base para detectar repetição.
    const previousRun = await this.options.ledger.find(idempotencyKey);
    if (previousRun?.status === 'FAILED' && typeof previousRun.metrics.errorCode === 'string') run.previousFailureCode = previousRun.metrics.errorCode;
    let claim = await this.options.ledger.claim(candidate, staleBefore);
    let inputGeneration: number;
    try {
      // Original por referência: o job lê a geração exata do bucket de originais; nada é copiado.
      inputGeneration = input.source ? input.source.generation : await this.objectStore.putInput(inputKey, input.fileBytes!, {
        'input-sha256': contentHash, 'document-id': input.documentId, 'request-id': input.requestId,
        'mode': input.mode, 'idempotency-key': idempotencyKey,
      });
    } catch (error) {
      // Falha no upload inicial não pode deixar o ledger preso em SUBMITTING:
      // marca FAILED para que a próxima tentativa (claim de FAILED) retome de imediato.
      const code = error instanceof CloudRunJobError ? error.code : 'INPUT_UPLOAD_FAILED';
      if (claim.owner) {
        await this.options.ledger.updateSubmitting(claim.record.id, claim.record.updatedAt, { status: 'FAILED', updatedAt: this.now(), finishedAt: this.now(), errorCode: code, metrics: { ...claim.record.metrics, errorCode: code } });
      }
      throw error;
    }

    while (true) {
      if (input.signal?.aborted) throw new CloudRunJobError('REQUEST_ABORTED', 499);
      if (this.now().getTime() >= deadline.at) throw new CloudRunJobError('JOB_TIMEOUT', 504);

      const storedOutput = await this.objectStore.getOutput(outputKey, outputLimit(input.mode));
      if (storedOutput && claim.record.status === 'COMPLETED') {
        verifyOutput(storedOutput, { ...input, inputKey }, this.options.imageDigest, this.options.enableOcr, inputGeneration);
        return { bytes: storedOutput.bytes, contentType: storedOutput.contentType };
      }

      if (claim.record.status === 'COMPLETED') throw new CloudRunJobError('OUTPUT_MISSING', 502);
      if (claim.owner) {
        // Persist uncertainty before the external request: a lost response must not cause a second dispatch.
        const pendingMetrics = { ...claim.record.metrics, submissionUncertain: true };
        const dispatchTime = new Date(Math.max(this.now().getTime(), claim.record.updatedAt.getTime() + 1));
        const claimed = await this.options.ledger.updateSubmitting(claim.record.id, claim.record.updatedAt, { updatedAt: dispatchTime, metrics: pendingMetrics });
        if (!claimed) {
          const latest = await this.options.ledger.find(idempotencyKey);
          if (!latest) throw new CloudRunJobError('JOB_STATE_MISSING', 502);
          claim = { owner: false, record: latest };
          continue;
        }
        claim = { owner: true, record: { ...claim.record, updatedAt: dispatchTime, metrics: pendingMetrics } };
        try {
          const operation = await this.startJob({ ...input, inputKey, inputGeneration, outputKey, idempotencyKey });
          const runningMetrics = { ...claim.record.metrics, submissionUncertain: false, inputGeneration, inputBytes: input.source?.sizeBytes ?? input.fileBytes!.length, operationName: operation.name };
          claim = { owner: false, record: { ...claim.record, status: 'RUNNING', metrics: runningMetrics, updatedAt: this.now() } };
          await this.options.ledger.update(claim.record.id, { status: 'RUNNING', updatedAt: this.now(), metrics: runningMetrics });
        } catch (error) {
          // A 4xx response is a definitive rejection; timeouts and transport/5xx errors are ambiguous.
          const code = error instanceof CloudRunJobError ? error.code : 'JOB_SUBMISSION_FAILED';
          if (/^CLOUD_RUN_HTTP_4\d\d$/.test(code) && code !== 'CLOUD_RUN_HTTP_408') {
            await this.options.ledger.update(claim.record.id, { status: 'FAILED', updatedAt: this.now(), finishedAt: this.now(), errorCode: code, metrics: { ...claim.record.metrics, submissionUncertain: false, errorCode: code } });
          }
          throw error;
        }
      }

      const current = await this.options.ledger.find(idempotencyKey);
      if (!current) throw new CloudRunJobError('JOB_STATE_MISSING', 502);
      claim = { owner: false, record: current };
      if (current.status === 'FAILED') throw new CloudRunJobError(String(current.metrics.errorCode ?? 'JOB_FAILED'), 502);
      const operationName = typeof current.metrics.operationName === 'string' ? current.metrics.operationName : undefined;
      const recoveredExecutionName = !operationName && typeof current.metrics.executionName === 'string' && current.metrics.executionName.startsWith('projects/')
        ? current.metrics.executionName
        : undefined;
      if (operationName || (current.status === 'RUNNING' && recoveredExecutionName)) {
        try {
          const executionName = operationName
            ? await this.waitForExecution(operationName, input.signal, deadline)
            : await this.waitForExecutionResource(recoveredExecutionName!, input.signal, deadline);
          const output = await this.waitForOutput(outputKey, input, deadline);
          verifyOutput(output, { ...input, inputKey }, this.options.imageDigest, this.options.enableOcr, inputGeneration);
          const completedMetrics = { ...current.metrics, executionName, outputGeneration: output.generation, outputSha256: sha256(output.bytes) };
          const updated = await this.options.ledger.updateRunning(current.id, current.updatedAt, { status: 'COMPLETED', updatedAt: this.now(), finishedAt: this.now(), metrics: completedMetrics });
          if (!updated && (await this.options.ledger.find(idempotencyKey))?.status !== 'COMPLETED') throw new CloudRunJobError('JOB_STATE_CONFLICT', 409);
          return { bytes: output.bytes, contentType: output.contentType };
        } catch (error) {
          if (error instanceof CloudRunTerminalError) {
            const specific = await this.readErrorMarker(outputKey);
            const code = specific ?? error.code;
            await this.options.ledger.updateRunning(current.id, current.updatedAt, { status: 'FAILED', updatedAt: this.now(), finishedAt: error.finishedAt ?? this.now(), errorCode: code, metrics: { ...current.metrics, errorCode: code, ...(specific ? { cloudRunErrorCode: error.code } : {}), ...(error.executionName ? { executionName: error.executionName } : {}), ...(error.reason ? { terminalReason: error.reason } : {}) } });
            if (specific) throw new CloudRunJobError(specific, 502);
          }
          throw error;
        }
      }

      if (current.status === 'SUBMITTING' && current.metrics.submissionUncertain === true) {
        // POST aceito com resposta perdida: correlaciona pela chave no template
        // da execução em vez de despachar de novo; sem correspondência após a
        // idade máxima, marca falha de envio para a próxima tentativa retomar.
        const outcome = await this.recoverUncertainSubmission(current);
        if (outcome !== 'wait') continue;
      }

      if (current.status === 'SUBMITTING' && current.metrics.submissionUncertain !== true && current.startedAt <= staleBefore) {
        claim = await this.options.ledger.claim({ ...candidate, id: current.id, startedAt: this.now(), updatedAt: this.now() }, staleBefore);
        continue;
      }
      await this.sleep(Math.min(this.options.pollIntervalMs, Math.max(1, deadline.at - this.now().getTime())), input.signal);
    }
  }

  /** Código específico gravado pelo job; leitura best-effort (falha aqui mantém o código genérico). */
  private async readErrorMarker(outputKey: string): Promise<string | undefined> {
    if (!this.objectStore.getErrorMarker) return undefined;
    try {
      const marker = await this.objectStore.getErrorMarker(`${outputKey}.error`);
      return marker && JOB_ERROR_MARKER_CODES.has(marker.errorCode) ? marker.errorCode : undefined;
    } catch {
      return undefined;
    }
  }

  private async startJob(input: {
    mode: CloudRunJobMode; documentId: string; requestId: string; expectedSha256: string;
    batchRequest?: Record<string, unknown>; inputKey: string; inputGeneration: number;
    outputKey: string; idempotencyKey: string; source?: CloudRunJobSource; signal?: AbortSignal;
  }) {
    const batchRequest = input.batchRequest ? stableJson(input.batchRequest) : 'null';
    const args = [
      '--input-key', input.inputKey, '--input-generation', String(input.inputGeneration),
      '--output-key', input.outputKey, '--sha256', input.expectedSha256,
      '--document-id', input.documentId, '--request-id', input.requestId,
      '--run-id', input.batchRequest?.runId ? String(input.batchRequest.runId) : input.requestId,
      '--mode', input.mode,
    ];
    const token = await this.accessToken();
    const signal = mergeTimeoutSignal(input.signal, this.options.timeoutMs);
    const response = await this.fetchImpl(this.jobRunUrl(), {
      method: 'POST', signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ overrides: { containerOverrides: [{ args, env: [
        { name: 'JOB_INPUT_BUCKET', value: this.options.inputBucket },
        { name: 'JOB_OUTPUT_BUCKET', value: this.options.outputBucket },
        { name: 'JOB_IMAGE_DIGEST', value: this.options.imageDigest },
        { name: 'DOCUMENT_PARSER_ENABLE_OCR', value: String(this.options.enableOcr) },
        { name: 'JOB_BATCH_REQUEST', value: batchRequest },
        // Correlação remota leve: a chave fica no template da execução
        // (visível em executions.list/get) para recuperar um POST aceito
        // cuja resposta se perdeu antes de gravar operationName.
        { name: 'JOB_DOCUMENT_ID', value: input.documentId },
        { name: 'JOB_REQUEST_ID', value: input.requestId },
        ...(input.source ? [
          { name: 'JOB_SOURCE_BUCKET', value: input.source.bucket },
          { name: 'JOB_MAX_INPUT_BYTES', value: String(this.options.maxSourceBytes ?? input.source.sizeBytes) },
        ] : []),
      ] }] } }),
    });
    if (!response.ok) throw new CloudRunJobError(`CLOUD_RUN_HTTP_${response.status}`, 502);
    const body = await response.json() as { name?: unknown };
    if (typeof body.name !== 'string' || !body.name.startsWith('projects/')) throw new CloudRunJobError('CLOUD_RUN_INVALID_OPERATION', 502);
    return { name: body.name };
  }

  private async waitForExecution(operationName: string, signal: AbortSignal | undefined, deadline: JobDeadline) {
    const failures = { inARow: 0 };
    const operationUrl = `https://run.googleapis.com/v2/${operationName.replace(/^\//, '')}`;
    while (this.now().getTime() < deadline.at) {
      if (signal?.aborted) throw new CloudRunJobError('REQUEST_ABORTED', 499);
      const token = await this.accessToken();
      const operation = await this.pollJson(operationUrl, token, signal, deadline, failures, 'CLOUD_RUN_POLL_HTTP');
      if (!operation) continue;
      if (operation.done === true) {
        if (operation.error) {
          const details = typeof operation.error === 'object' && operation.error !== null ? operation.error as Record<string, unknown> : {};
          const reason = typeof details.code === 'number' && Number.isInteger(details.code) ? `OPERATION_ERROR_${details.code}` : 'OPERATION_ERROR_UNKNOWN';
          throw new CloudRunTerminalError('CLOUD_RUN_EXECUTION_FAILED', undefined, undefined, reason);
        }
        const responseObject = operation.response && typeof operation.response === 'object' ? operation.response as Record<string, unknown> : {};
        const execution = typeof responseObject.name === 'string' ? responseObject.name : undefined;
        if (!execution) throw new CloudRunJobError('CLOUD_RUN_EXECUTION_MISSING', 502);
        return this.waitForExecutionResource(execution, signal, deadline);
      }
      this.trackStart(deadline, operation.metadata);
      await this.sleep(this.options.pollIntervalMs, signal);
    }
    throw new CloudRunJobError('JOB_TIMEOUT', 504);
  }

  /** Consulta com falha passageira não diz nada sobre o job, que segue rodando: espera e consulta de novo. null = repetir. */
  private async pollJson(url: string, token: string, signal: AbortSignal | undefined, deadline: JobDeadline, failures: { inARow: number }, errorPrefix: string): Promise<Record<string, unknown> | null> {
    let failure: unknown;
    try {
      const response = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: mergeTimeoutSignal(signal, deadline.at - this.now().getTime()) });
      if (response.ok) {
        const body = await response.json() as Record<string, unknown>;
        failures.inARow = 0;
        return body;
      }
      failure = new CloudRunJobError(`${errorPrefix}_${response.status}`, 502);
      if (response.status < 500 && response.status !== 429 && response.status !== 408) throw failure;
    } catch (error) {
      if (error === failure || signal?.aborted || this.now().getTime() >= deadline.at) throw error;
      failure = error;
    }
    failures.inARow += 1;
    if (failures.inARow >= MAX_POLL_FAILURES) throw failure;
    await this.sleep(this.options.pollIntervalMs, signal);
    return null;
  }

  /**
   * Job à espera de vaga na região não gasta o próprio prazo: ele conta do início. A espera tem teto separado e, ao
   * estourar, o job continua na fila do Cloud Run e a próxima tentativa o reencontra pelo registro.
   */
  private trackStart(deadline: JobDeadline, execution: unknown) {
    if (!this.options.queueWaitMs || !execution || typeof execution !== 'object') return;
    const { createTime, startTime } = execution as Record<string, unknown>;
    if (typeof createTime !== 'string') return;
    const now = this.now().getTime();
    if (typeof startTime !== 'string') {
      if (now >= deadline.queueEnd) throw new CloudRunJobError('JOB_QUEUE_TIMEOUT', 504);
      deadline.at = Math.max(deadline.at, now + this.options.timeoutMs);
      return;
    }
    const started = Date.parse(startTime);
    if (Number.isFinite(started) && started > deadline.queueEnd - this.options.queueWaitMs) deadline.at = Math.min(started, now) + this.options.timeoutMs;
  }

  /** Match an uncertain submission against recent job executions using the
   * correlation key (JOB_DOCUMENT_ID/JOB_REQUEST_ID) carried in the execution
   * template — the overrides are visible through executions.list. */
  private async correlateRecentExecution(record: CloudRunJobRecord): Promise<{ executionName: string; inputGeneration?: number } | null> {
    const token = await this.accessToken();
    let pageToken: string | undefined;
    for (let page = 0; page < 3; page++) {
      const url = new URL(`https://run.googleapis.com/v2/projects/${encodeURIComponent(this.options.project)}/locations/${encodeURIComponent(this.options.region)}/jobs/${encodeURIComponent(this.options.job)}/executions`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const response = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) return null;
      const body = await response.json() as {
        executions?: Array<{ name?: unknown; template?: { containers?: Array<{ env?: Array<{ name?: unknown; value?: unknown }>; args?: string[] }> } }>;
        nextPageToken?: unknown;
      };
      for (const execution of body.executions ?? []) {
        const container = execution.template?.containers?.[0];
        const env = container?.env ?? [];
        const envValue = (name: string) => env.find((item) => item.name === name)?.value;
        if (envValue('JOB_DOCUMENT_ID') !== record.documentId || envValue('JOB_REQUEST_ID') !== record.metrics.requestId) continue;
        if (typeof execution.name !== 'string' || !execution.name.startsWith('projects/')) continue;
        const args = container?.args ?? [];
        const generationIndex = args.indexOf('--input-generation');
        const rawGeneration = generationIndex >= 0 ? args[generationIndex + 1] : undefined;
        const inputGeneration = typeof rawGeneration === 'string' && /^\d+$/.test(rawGeneration) ? Number(rawGeneration) : undefined;
        return { executionName: execution.name, ...(inputGeneration !== undefined ? { inputGeneration } : {}) };
      }
      if (typeof body.nextPageToken !== 'string' || body.nextPageToken.length === 0) return null;
      pageToken = body.nextPageToken;
    }
    return null;
  }

  /** Recover a SUBMITTING record whose dispatch response was lost.
   * 'wait': below the minimum age, or a transient listing failure.
   * 'recovered': promoted to RUNNING from the remotely correlated execution —
   * no second dispatch happens.
   * 'lost': no matching execution past the maximum age — a send failure, so
   * the next attempt claims the FAILED record and retries safely. */
  private async recoverUncertainSubmission(record: CloudRunJobRecord): Promise<'wait' | 'recovered' | 'lost'> {
    if (typeof record.metrics.requestId !== 'string') return 'lost';
    const ageMs = this.now().getTime() - record.updatedAt.getTime();
    if (ageMs < this.submissionRecoveryMinAgeMs) return 'wait';
    let match: { executionName: string; inputGeneration?: number } | null = null;
    try {
      match = await this.correlateRecentExecution(record);
    } catch {
      return 'wait';
    }
    if (match) {
      const metrics = { ...record.metrics, submissionUncertain: false, correlationRecovered: true, executionName: match.executionName, ...(match.inputGeneration !== undefined ? { inputGeneration: match.inputGeneration } : {}) };
      const promoted = await this.options.ledger.updateSubmitting(record.id, record.updatedAt, { status: 'RUNNING', updatedAt: this.now(), metrics });
      if (!promoted) return 'wait';
      this.options.logger?.('document_parser.cloud_run_job.submission_recovered', { document_id: record.documentId, request_id: record.metrics.requestId });
      return 'recovered';
    }
    if (ageMs < this.submissionRecoveryMaxAgeMs) return 'wait';
    const failed = await this.options.ledger.updateSubmitting(record.id, record.updatedAt, { status: 'FAILED', updatedAt: this.now(), finishedAt: this.now(), errorCode: 'SUBMISSION_LOST', metrics: { ...record.metrics, submissionUncertain: false, errorCode: 'SUBMISSION_LOST' } });
    if (!failed) return 'wait';
    this.options.logger?.('document_parser.cloud_run_job.submission_lost', { document_id: record.documentId, request_id: record.metrics.requestId });
    return 'lost';
  }

  private async waitForExecutionResource(executionName: string, signal: AbortSignal | undefined, deadline: JobDeadline) {
    const failures = { inARow: 0 };
    const executionUrl = `https://run.googleapis.com/v2/${executionName.replace(/^\//, '')}`;
    while (this.now().getTime() < deadline.at) {
      if (signal?.aborted) throw new CloudRunJobError('REQUEST_ABORTED', 499);
      const token = await this.accessToken();
      const polled = await this.pollJson(executionUrl, token, signal, deadline, failures, 'CLOUD_RUN_EXECUTION_HTTP');
      if (!polled) continue;
      const execution = polled as { completionTime?: unknown; conditions?: Array<{ type?: unknown; state?: unknown; reason?: unknown; executionReason?: unknown }> };
      if (execution.completionTime) {
        const completed = execution.conditions?.find((condition) => condition.type === 'Completed');
        if (completed?.state !== 'CONDITION_SUCCEEDED' && completed?.state !== 'CONDITION_FAILED') {
          await this.sleep(this.options.pollIntervalMs, signal);
          continue;
        }
        if (completed?.state !== 'CONDITION_SUCCEEDED') {
          // Cloud Run's nonzero exit code does not establish an OOM condition.
          const code = completed?.reason === 'PROGRESS_DEADLINE_EXCEEDED'
            ? 'CLOUD_RUN_EXECUTION_TIMEOUT'
            : completed?.executionReason === 'NON_ZERO_EXIT_CODE'
              ? 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE'
              : completed?.executionReason === 'CANCELLED'
                ? 'CLOUD_RUN_EXECUTION_CANCELLED'
                : 'CLOUD_RUN_EXECUTION_FAILED';
          const parsedTime = typeof execution.completionTime === 'string' ? new Date(execution.completionTime) : undefined;
          const finishedAt = parsedTime && !Number.isNaN(parsedTime.getTime()) ? parsedTime : undefined;
          const reason = typeof completed?.executionReason === 'string' ? completed.executionReason : typeof completed?.reason === 'string' ? completed.reason : undefined;
          throw new CloudRunTerminalError(code, executionName, finishedAt, reason);
        }
        return executionName;
      }
      this.trackStart(deadline, execution);
      await this.sleep(this.options.pollIntervalMs, signal);
    }
    throw new CloudRunJobError('JOB_TIMEOUT', 504);
  }

  private async waitForOutput(key: string, input: { mode: CloudRunJobMode; documentId: string; requestId: string; expectedSha256: string; signal?: AbortSignal }, deadline: JobDeadline) {
    while (this.now().getTime() < deadline.at) {
      const output = await this.objectStore.getOutput(key, outputLimit(input.mode));
      if (output) return output;
      await this.sleep(this.options.pollIntervalMs, input.signal);
    }
    throw new CloudRunJobError('JOB_OUTPUT_TIMEOUT', 504);
  }

  private async accessToken() {
    const client = await this.auth.getClient();
    const result = await client.getAccessToken();
    if (!result.token) throw new CloudRunJobError('GOOGLE_ADC_TOKEN_UNAVAILABLE', 503);
    return result.token;
  }

  private jobRunUrl() {
    return `https://run.googleapis.com/v2/projects/${encodeURIComponent(this.options.project)}/locations/${encodeURIComponent(this.options.region)}/jobs/${encodeURIComponent(this.options.job)}:run`;
  }
}

/** A região tem cota de processadores: um lote pode esperar outro job (vídeo, livro) terminar. */
export const CLOUD_RUN_JOB_QUEUE_WAIT_MS = 8 * 60_000;

/** O job não chegou a ler nada (nuvem sem vaga ou recusando pedidos): o trabalho espera e a tentativa não conta. */
export const CAPACITY_CODES = new Set(['JOB_QUEUE_TIMEOUT', 'CLOUD_RUN_HTTP_429', 'CLOUD_RUN_HTTP_503', 'SUBMISSION_LOST']);

/** Consultas seguidas com falha antes de desistir de acompanhar o job. */
const MAX_POLL_FAILURES = 10;

/** `at`: fim do prazo do job, contado do início dele. `queueEnd`: até quando esperar que ele comece. */
type JobDeadline = { at: number; queueEnd: number };

/** Falhas terminais de execução que podem ser de infra na 1ª vez, mas são determinísticas se repetem na reexecução. */
const REPEATABLE_TERMINAL_CODES = new Set(['CLOUD_RUN_EXECUTION_FAILED', 'JOB_FAILED', 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE']);

export class CloudRunJobError extends Error {
  /**
   * true quando o job foi reexecutado e terminou de novo com a MESMA falha terminal registrada no ledger na execução
   * anterior (ex.: PDF só de imagem com OCR desligado). Nova tentativa não muda o resultado: falha permanente.
   */
  repeatedTerminalFailure = false;
  constructor(readonly code: string, readonly statusCode: number) { super(code); this.name = 'CloudRunJobError'; }
}

class CloudRunTerminalError extends CloudRunJobError {
  constructor(code: string, readonly executionName?: string, readonly finishedAt?: Date, readonly reason?: string) { super(code, 502); }
}

export class GcsCloudRunJobObjectStore implements CloudRunJobObjectStore {
  private readonly storage = new Storage();
  constructor(private readonly inputBucket: string, private readonly outputBucket: string) {}

  async putInput(key: string, bytes: Buffer, metadata: Record<string, string>) {
    const file = this.storage.bucket(this.inputBucket).file(key);
    try {
      await file.save(bytes, { resumable: false, preconditionOpts: { ifGenerationMatch: 0 }, metadata: { contentType: 'application/pdf', metadata } });
    } catch (error) {
      const status = (error as { code?: number }).code;
      if (status !== 412 && status !== 409) throw error;
      const [existing] = await file.getMetadata();
      const storedMeta = existing.metadata ?? {};
      if (storedMeta['input-sha256'] !== metadata['input-sha256'] || Number(existing.size) !== bytes.length) throw new CloudRunJobError('INPUT_OBJECT_CONFLICT', 409);
      return Number(existing.generation);
    }
    const [created] = await file.getMetadata();
    return Number(created.generation);
  }

  async getOutput(key: string, maxBytes: number) {
    const file = this.storage.bucket(this.outputBucket).file(key);
    let metadata;
    try { [metadata] = await file.getMetadata(); }
    catch (error) { if ((error as { code?: number }).code === 404) return null; throw error; }
    const generation = Number(metadata.generation);
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(generation) || size < 0 || size > maxBytes) throw new CloudRunJobError('OUTPUT_TOO_LARGE_OR_INVALID', 502);
    const version = this.storage.bucket(this.outputBucket).file(key, { generation });
    const [bytes] = await version.download();
    return { bytes, generation, contentType: metadata.contentType ?? 'application/octet-stream', metadata: (metadata.metadata ?? {}) as Record<string, string> };
  }

  async getErrorMarker(key: string) {
    const file = this.storage.bucket(this.outputBucket).file(key);
    let metadata;
    try { [metadata] = await file.getMetadata(); }
    catch (error) { if ((error as { code?: number }).code === 404) return null; throw error; }
    if (Number(metadata.size) > 4096) return null;
    const [bytes] = await file.download();
    const parsed = JSON.parse(bytes.toString('utf8')) as { errorCode?: unknown };
    return typeof parsed.errorCode === 'string' ? { errorCode: parsed.errorCode } : null;
  }
}

function isJobPath(pathname: string): boolean {
  return ['/chunk', '/chunk/v2', '/knowledge/batch/v1', '/knowledge/inspect/v1', '/v1/parse'].includes(pathname);
}

async function parseRequest(request: Request, pathname: string, options: Pick<CloudRunJobFetchOptions, 'sourceBucket' | 'maxSourceBytes'>) {
  const form = await request.formData();
  const file = form.get('file');
  const rawSource = form.get('source');
  if (pathname === '/knowledge/inspect/v1' && typeof rawSource !== 'string') throw new CloudRunJobError('SOURCE_REQUIRED', 400);
  if (typeof rawSource === 'string' && isBlob(file)) throw new CloudRunJobError('INVALID_SOURCE', 400);
  const source = typeof rawSource === 'string' && (pathname === '/knowledge/batch/v1' || pathname === '/knowledge/inspect/v1')
    ? parseSource(rawSource, options)
    : undefined;
  if (!source && !isBlob(file)) throw new CloudRunJobError('FILE_REQUIRED', 400);
  const fileBytes = source ? undefined : Buffer.from(await (file as File).arrayBuffer());
  const headers = request.headers;
  const rawRequest = form.get('request');
  const batchRequest = pathname === '/knowledge/batch/v1' && typeof rawRequest === 'string'
    ? parseBatchRequest(rawRequest)
    : undefined;
  const mode: CloudRunJobMode = pathname === '/chunk' ? 'chunk-v1' : pathname === '/chunk/v2' ? 'chunk-v2' : pathname === '/knowledge/batch/v1' ? 'batch' : pathname === '/knowledge/inspect/v1' ? 'inspect' : 'parse';
  const documentId = headers.get('X-Document-Id') ?? String(batchRequest?.documentId ?? '');
  const expectedSha256 = (headers.get('X-Expected-SHA256') ?? String(batchRequest?.contentHash ?? '')).toLowerCase();
  const requestId = headers.get('X-Request-Id') ?? stableUuid(`${mode}:${documentId}:${expectedSha256}:${stableJson(batchRequest ?? {})}`);
  if (!isUuid(documentId) || !isUuid(requestId) || !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new CloudRunJobError('INVALID_REQUEST_IDENTITY', 400);
  if (batchRequest && (batchRequest.documentId !== documentId || batchRequest.contentHash !== expectedSha256 || !isUuid(String(batchRequest.runId)))) throw new CloudRunJobError('INVALID_BATCH_REQUEST', 400);
  if (mode === 'batch' && !batchRequest) throw new CloudRunJobError('INVALID_BATCH_REQUEST', 400);
  if (source && source.sha256 !== expectedSha256) throw new CloudRunJobError('INVALID_SOURCE', 400);
  return { mode, documentId, requestId, expectedSha256, fileBytes, batchRequest, source };
}

/** Valida a referência ao original: só o bucket configurado, chave segura, geração exata e tamanho dentro do teto. */
function parseSource(raw: string, options: Pick<CloudRunJobFetchOptions, 'sourceBucket' | 'maxSourceBytes'>): CloudRunJobSource {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value) || Buffer.byteLength(raw) > 4096) throw new Error();
    parsed = value as Record<string, unknown>;
  } catch { throw new CloudRunJobError('INVALID_SOURCE', 400); }
  if (!options.sourceBucket || parsed.bucket !== options.sourceBucket) throw new CloudRunJobError('SOURCE_NOT_ALLOWED', 403);
  const { objectKey, generation, sizeBytes, sha256: hash } = parsed;
  if (parsed.version !== 'document-original-ref/v1' || parsed.provider !== 'gcs'
    || typeof objectKey !== 'string' || !/^[A-Za-z0-9._/-]{1,512}$/.test(objectKey) || objectKey.split('/').some((part) => part === '' || part === '.' || part === '..')
    || typeof generation !== 'string' || !/^[1-9]\d{0,18}$/.test(generation) || !Number.isSafeInteger(Number(generation))
    || typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0
    || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new CloudRunJobError('INVALID_SOURCE', 400);
  }
  if (sizeBytes > (options.maxSourceBytes ?? MAX_INPUT_BYTES)) throw new CloudRunJobError('INPUT_TOO_LARGE', 413);
  return { bucket: options.sourceBucket, objectKey, generation: Number(generation), sizeBytes, sha256: hash };
}

function parseBatchRequest(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Buffer.byteLength(raw) > 16_384) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new CloudRunJobError('INVALID_BATCH_REQUEST', 400); }
}

function verifyOutput(output: { bytes: Buffer; contentType: string; metadata: Record<string, string> }, input: {
  mode: CloudRunJobMode; documentId: string; requestId: string; expectedSha256: string;
  inputKey: string; batchRequest?: Record<string, unknown>;
}, imageDigest: string, enableOcr: boolean, inputGeneration?: number) {
  if (sha256(output.bytes) !== output.metadata['output-sha256']) throw new CloudRunJobError('OUTPUT_CHECKSUM_MISMATCH', 502);
  const explicitIdentityKeys = ['input-sha256', 'input-generation', 'document-id', 'request-id', 'run-id', 'mode', 'image-digest'];
  const hasExplicitIdentity = explicitIdentityKeys.some((key) => Object.hasOwn(output.metadata, key));
  if (hasExplicitIdentity) {
    if (output.metadata['input-sha256'] !== input.expectedSha256 || output.metadata['document-id'] !== input.documentId || output.metadata['request-id'] !== input.requestId || output.metadata['run-id'] !== String(input.batchRequest?.runId ?? input.requestId) || output.metadata.mode !== input.mode || output.metadata['image-digest'] !== imageDigest) {
      throw new CloudRunJobError('OUTPUT_IDENTITY_MISMATCH', 502);
    }
    if (inputGeneration !== undefined && output.metadata['input-generation'] !== String(inputGeneration)) throw new CloudRunJobError('OUTPUT_GENERATION_MISMATCH', 502);
  } else {
    // Compatibility with the already deployed Job contract: it stores a fingerprint
    // that commits to every request identity field, input generation, OCR mode, and
    // configured image digest, even though the fields are not duplicated as metadata.
    const parserVersion = output.metadata['parser-version'];
    if (output.metadata['contract-version'] !== 'cloud-run-parser-job/v1' || !parserVersion || inputGeneration === undefined) {
      throw new CloudRunJobError('OUTPUT_IDENTITY_MISMATCH', 502);
    }
    const fingerprint = sha256(Buffer.from(pythonCanonicalJson({
      contract: 'cloud-run-parser-job/v1', parser: parserVersion, input_key: input.inputKey,
      generation: inputGeneration, sha256: input.expectedSha256, document_id: input.documentId,
      request_id: input.requestId, run_id: input.batchRequest?.runId ?? input.requestId,
      mode: input.mode, batch_request: input.batchRequest ?? null, ocr: enableOcr, image_digest: imageDigest,
    })));
    if (output.metadata['job-fingerprint'] !== fingerprint) throw new CloudRunJobError('OUTPUT_IDENTITY_MISMATCH', 502);
  }
  if (output.contentType.split(';')[0]?.trim() !== expectedContentType(input.mode)) throw new CloudRunJobError('OUTPUT_CONTENT_TYPE_MISMATCH', 502);
  if (output.bytes.length === 0 || output.bytes.length > outputLimit(input.mode)) throw new CloudRunJobError('OUTPUT_TOO_LARGE_OR_INVALID', 502);
}

function outputLimit(mode: CloudRunJobMode) { return mode === 'chunk-v1' || mode === 'chunk-v2' ? MAX_CHUNK_OUTPUT_BYTES : MAX_GENERAL_OUTPUT_BYTES; }
function expectedContentType(mode: CloudRunJobMode) { return mode === 'chunk-v2' ? 'application/vnd.doc-chunker.v2+zip' : mode === 'batch' ? 'application/vnd.knowledge-batch.v1+json' : mode === 'inspect' ? 'application/vnd.knowledge-inspect.v1+json' : 'application/json'; }
function isBlob(value: FormDataEntryValue | null): value is File { return typeof value === 'object' && value !== null && 'arrayBuffer' in value; }
function isUuid(value: string) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function sha256(value: Buffer) { return createHash('sha256').update(value).digest('hex'); }
function stableJson(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
}
function pythonCanonicalJson(value: unknown): string {
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(sort);
    if (!item || typeof item !== 'object') return item;
    const entries = Object.entries(item as Record<string, unknown>).sort(([a], [b]) => compareCodePoints(a, b));
    return Object.fromEntries(entries.map(([key, nested]) => [key, sort(nested)]));
  };
  return JSON.stringify(sort(value)).replace(/[^\x00-\x7F]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
function compareCodePoints(left: string, right: string) {
  const a = [...left].map((character) => character.codePointAt(0)!);
  const b = [...right].map((character) => character.codePointAt(0)!);
  for (let index = 0; index < Math.min(a.length, b.length); index++) if (a[index] !== b[index]) return a[index]! - b[index]!;
  return a.length - b.length;
}
function stableUuid(value: string) {
  const hex = createHash('sha256').update(value).digest('hex').slice(0, 32).split('');
  hex[12] = '5'; hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const raw = hex.join('');
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}
export function stableCloudRunJobRequestId(...parts: string[]) { return stableUuid(parts.join(':')); }
function mergeTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs));
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}
async function abortableSleep(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) throw new CloudRunJobError('REQUEST_ABORTED', 499);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new CloudRunJobError('REQUEST_ABORTED', 499)); }, { once: true });
  });
}
