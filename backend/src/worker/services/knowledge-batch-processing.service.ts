import { isStorageObjectConflict } from './storage-conflict.js';
import { createHash, randomUUID } from 'node:crypto';
import { KnowledgeProcessingRunStatus } from '@prisma/client';
import { env } from '../../config/env.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import {
  KnowledgeProcessingRepository,
  type CreateKnowledgeRunInput,
} from '../../repositories/knowledge-processing.repository.js';
import { CAPACITY_CODES, CLOUD_RUN_JOB_QUEUE_WAIT_MS } from './document-parser/cloud-run-job-fetch.adapter.js';
import { KnowledgeBatchClient, type KnowledgeSourceRef } from './doc-chunker/knowledge-batch.client.js';

const ARTIFACT_BUCKET = 'document-parser-artifacts';
const LEASE_SECONDS = 90;
/**
 * Falhas que indicam lote pesado demais para a memória/tempo do job: divide já na 1ª ocorrência
 * em vez de repetir o mesmo intervalo (cada tentativa custa minutos de job).
 */
const RESOURCE_SPLIT_CODES = new Set([
  'RESPONSE_TOO_LARGE', 'OUTPUT_TOO_LARGE', 'BATCH_OUT_OF_MEMORY', 'BATCH_PROCESS_KILLED', 'BATCH_TIMEOUT',
  'CLOUD_RUN_EXECUTION_TIMEOUT', 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE', 'JOB_TIMEOUT',
]);

/** O lote foi lido e salvo; quem falhou foi o banco ao confirmar. A próxima entrega reaproveita a leitura. */
class CheckpointCommitError extends Error {}

type KnowledgeLease = NonNullable<Awaited<ReturnType<KnowledgeProcessingRepository['acquireRunLease']>>>;
type ClaimedBatch = Exclude<NonNullable<Awaited<ReturnType<KnowledgeProcessingRepository['claimNextBatch']>>>, 'THROTTLED'>;
type BatchClient = Pick<KnowledgeBatchClient, 'convert'>;
type Storage = {
  upload(path: string, body: Buffer, options: { contentType: string; upsert: boolean }): Promise<{ error: unknown | null }>;
  download(path: string): Promise<{ data: Blob | null; error: unknown | null }>;
};
type Logger = (event: string, fields: Record<string, unknown>) => void;

export type KnowledgeBatchProcessingInput = Omit<CreateKnowledgeRunInput, 'batchSize' | 'pageBudgetSeconds'> & {
  pageBudgetSeconds?: number;
  fileName?: string;
  mimeType?: string;
  fileBytes?: Uint8Array;
  /** Original por referência (livro grande): o job lê direto do bucket de originais. */
  source?: KnowledgeSourceRef;
  /**
   * Fatia limitada (livro grande): processa no máximo N lotes ou até o prazo e devolve CONTINUE,
   * para o worker reenfileirar uma continuação em vez de segurar a tarefa por horas.
   */
  slice?: { maxBatches: number; maxMs: number; globalLimit?: number; /** Lotes simultâneos deste documento (padrão 1). */ parallelBatches?: number };
  owner?: string;
  leaseSeconds?: number;
  signal?: AbortSignal;
};

export type KnowledgeBatchProcessingResult = {
  runId: string;
  status: 'QUEUED' | 'RUNNING' | 'PAUSED_TIMEOUT' | 'FAILED' | 'READY_TO_PUBLISH' | 'COMPLETED' | 'CANCELLED' | 'LOCKED' | 'CONTINUE' | 'THROTTLED';
  /** Soma das tentativas de todos os lotes: cresce a cada claim, serve de chave para a continuação. */
  attemptsTotal: number;
  /** Mensagem final da execução (ex.: qual página falhou), quando houver. */
  errorMessage?: string | null;
  completedPages: number;
  totalPages: number;
  completedBatches: number;
  totalBatches: number;
  retryable: boolean;
};

/** Processes one bounded slice of a durable run; a queue retry resumes from committed batches. */
export class KnowledgeBatchProcessingService {
  constructor(private readonly dependencies: {
    repository?: KnowledgeProcessingRepository;
    client: BatchClient;
    storage?: Storage;
    logger?: Logger;
    now?: () => Date;
    heartbeatIntervalMs?: number;
    featureEnabled?: boolean;
    /** Pausa entre novas tentativas de gravar o checkpoint. */
    storageRetryMs?: number;
    /** Pausa entre consultas a um lease ocupado (até ele vencer, se o dono caiu). */
    lockRetryMs?: number;
  }) {}

  async process(input: KnowledgeBatchProcessingInput): Promise<KnowledgeBatchProcessingResult> {
    if (!(this.dependencies.featureEnabled ?? env.KNOWLEDGE_BATCH_PROCESSING_ENABLED)) throw new Error('O processamento em lotes da base de conhecimento está desativado.');
    const repository = this.dependencies.repository ?? new KnowledgeProcessingRepository();
    const storage = this.dependencies.storage ?? supabaseAdmin.storage.from(ARTIFACT_BUCKET) as unknown as Storage;
    const now = this.dependencies.now ?? (() => new Date());
    const owner = input.owner ?? randomUUID();
    const batchSize = env.KNOWLEDGE_BATCH_SIZE;
    const run = await repository.createOrResumeRun({
      ...input,
      batchSize,
      pageBudgetSeconds: input.pageBudgetSeconds ?? env.KNOWLEDGE_DOCUMENT_BUDGET_SECONDS,
    });
    if (input.explicitRestartKey && run.status === KnowledgeProcessingRunStatus.QUEUED) {
      const candidates = await repository.findReusableCheckpoints(run.id);
      for (const candidate of candidates) {
        try {
          const { targetBatchId, sourceBatch } = candidate;
          const sourcePath = buildArtifactPath(input.teacherId, input.documentId, sourceBatch.runId, sourceBatch.batchKey);
          if (sourceBatch.artifactPath !== sourcePath || !sourceBatch.artifactChecksum || !sourceBatch.manifest) continue;
          const artifactBytes = await verifyStoredArtifact(storage, sourcePath, sourceBatch.artifactChecksum);
          validateReusableArtifact(artifactBytes, sourceBatch.manifest, {
            documentId: input.documentId,
            runId: sourceBatch.run.id,
            contentHash: input.contentHash,
            configurationHash: input.configurationHash,
            parserVersion: input.parserVersion,
            pageStart: sourceBatch.pageStart,
            pageEnd: sourceBatch.pageEnd,
            schemaVersion: input.schemaVersion ?? 'knowledge-batch-v1',
          });
          await repository.adoptReusableCheckpoint(targetBatchId, sourceBatch.id);
        } catch (error) {
          this.log('knowledge.checkpoint.reuse_rejected', {
            run_id: run.id, batch_id: candidate.targetBatchId, stage: 'checkpoint_validation',
            error_code: errorCode(error), heartbeat_at: now().toISOString(),
          });
        }
      }
      await repository.markRunReadyIfAllCheckpointsComplete(run.id);
    }
    const leaseDuration = input.leaseSeconds ?? LEASE_SECONDS;
    let lease = await repository.acquireRunLease(run.id, owner, leaseDuration);
    // O dono pode ter caído sem liberar: espera o lease vencer antes de concluir que há mesmo outro executor.
    for (let round = Math.ceil(leaseDuration / 10) + 1; !lease && input.slice && round > 0 && !input.signal?.aborted; round -= 1) {
      const current = await repository.findRunProgress(run.id);
      if (!current || ['FAILED', 'READY_TO_PUBLISH', 'COMPLETED', 'CANCELLED'].includes(current.status)) break;
      await new Promise((resolve) => setTimeout(resolve, this.dependencies.lockRetryMs ?? 10_000));
      lease = await repository.acquireRunLease(run.id, owner, leaseDuration);
    }
    if (!lease) {
      const current = await repository.findRunProgress(run.id);
      const status = current && ['FAILED', 'READY_TO_PUBLISH', 'COMPLETED', 'CANCELLED'].includes(current.status)
        ? current.status
        : 'LOCKED';
      return await this.progress(repository, run.id, input.pageCount, status as KnowledgeBatchProcessingResult['status']);
    }

    try {
      await repository.recoverAbandonedBatches(lease);
      const sliceStartedAt = now().getTime();
      const leaseSeconds = input.leaseSeconds ?? LEASE_SECONDS;
      const parallel = Math.max(1, Math.min(input.slice?.parallelBatches ?? 1, input.slice?.globalLimit ?? Number.POSITIVE_INFINITY));
      const maxBatches = input.slice ? input.slice.maxBatches * parallel : Number.POSITIVE_INFINITY;
      let processedInSlice = 0;
      let running = 0;
      // Escritas na execução em fila única: dois lotes concluídos ao mesmo tempo não podem deixar de fechar a execução.
      let writes: Promise<unknown> = Promise.resolve();
      const exclusive = <T>(action: () => Promise<T>): Promise<T> => {
        const next = writes.then(action, action);
        writes = next.catch(() => undefined);
        return next;
      };
      let stop: 'ABORTED' | 'SLICE' | 'THROTTLED' | 'EMPTY' | 'FAILURE' | null = null;
      const failures: Array<{ batch: ClaimedBatch; error: unknown; startedAt: number }> = [];
      const heartbeat = this.startHeartbeat(repository, lease, leaseSeconds, now, exclusive);

      const claim = () => exclusive(async (): Promise<ClaimedBatch | null> => {
        if (stop) return null;
        if (input.signal?.aborted) { stop = 'ABORTED'; return null; }
        if (input.slice && processedInSlice > 0
          && (processedInSlice >= maxBatches || now().getTime() - sliceStartedAt >= input.slice.maxMs)) { stop = 'SLICE'; return null; }
        const batch = await repository.claimNextBatch(lease, input.slice?.globalLimit !== undefined ? { globalLimit: input.slice.globalLimit } : {});
        // Sem vaga por causa dos próprios lotes: só esta fila encerra; as outras seguem e pegam os próximos.
        if (batch === 'THROTTLED') { if (running === 0) stop = 'THROTTLED'; return null; }
        if (!batch) { stop = 'EMPTY'; return null; }
        processedInSlice += 1;
        running += 1;
        return batch;
      });

      const convertBatch = async (batch: ClaimedBatch) => {
        const startedAt = now().getTime();
        this.log('knowledge.batch.started', {
          run_id: run.id, batch_id: batch.id, page_start: batch.pageStart, page_end: batch.pageEnd,
          stage: 'conversion', heartbeat_at: now().toISOString(),
        });
        try {
          const beforeBatch = await repository.findRunProgress(run.id);
          if (!beforeBatch) throw new Error('Execução de conhecimento não encontrada antes da conversão.');
          const remainingBudgetSeconds = Math.max(1, beforeBatch.pageBudgetSeconds - beforeBatch.consumedSeconds);
          const documentDeadline = AbortSignal.timeout(remainingBudgetSeconds * 1000);
          const batchSignal = input.signal ? AbortSignal.any([input.signal, documentDeadline]) : documentDeadline;
          const result = await this.dependencies.client.convert({
            documentId: input.documentId, runId: run.id, contentHash: input.contentHash,
            configurationHash: input.configurationHash, pageStart: batch.pageStart, pageEnd: batch.pageEnd,
            profile: input.profile as Record<string, unknown>,
            ...(input.source ? { source: input.source } : { fileName: input.fileName, mimeType: input.mimeType, fileBytes: input.fileBytes }),
            signal: batchSignal,
          });
          if (result.manifest.parserVersion !== input.parserVersion) throw new Error('A versão do parser difere da identidade imutável da execução.');
          const artifactPath = buildArtifactPath(input.teacherId, input.documentId, run.id, batch.batchKey);
          await withStorageRetry(async () => {
          // A stale attempt must never replace the artifact committed by another lease.
          // An existing object is reusable only when its complete checksum matches.
          const upload = await storage.upload(artifactPath, result.artifact, { contentType: 'application/json', upsert: false });
          if (upload.error) {
            if (!isStorageObjectConflict(upload.error)) {
              throw new Error('Falha ao enviar checkpoint imutável para Storage privado.');
            }
            try { await verifyStoredArtifact(storage, artifactPath, result.artifactChecksum); }
            catch { throw new Error('Falha ao enviar checkpoint imutável para Storage privado.'); }
          }
          await verifyStoredArtifact(storage, artifactPath, result.artifactChecksum);
          }, this.dependencies.storageRetryMs ?? 2_000);
          await exclusive(async () => {
            if (!await heartbeat.flush()) throw new Error('Lease expirou antes da confirmação do checkpoint.');
            const completed = await repository.completeBatch(lease, batch.id, {
              path: artifactPath,
              checksum: result.artifactChecksum,
              manifest: result.manifest as never,
              durationMs: result.durationMs,
            }).catch((error: unknown) => { throw new CheckpointCommitError(safeMessage(error)); });
            if (!completed) throw new Error('Lease perdeu validade antes da conclusão do lote.');
          });
          this.log('knowledge.batch.completed', {
            run_id: run.id, batch_id: batch.id, page_start: batch.pageStart, page_end: batch.pageEnd,
            stage: 'checkpoint', duration_ms: result.durationMs, heartbeat_at: now().toISOString(),
            conversion_ms: result.manifest.conversionMs ?? null,
            peak_rss_bytes: result.manifest.peakRssBytes ?? null,
            peak_rss_scope: result.manifest.peakRssScope ?? null,
            ocr_requested_pages: result.manifest.pages?.filter((page) => page.ocrEvidence?.requested).length ?? null,
            ocr_observed_pages: result.manifest.pages?.filter((page) => page.ocrEvidence?.effective === 'OBSERVED').length ?? null,
            ocr_evidence_unknown_pages: result.manifest.pages?.filter((page) => !page.ocrEvidence || page.ocrEvidence.effective === 'UNKNOWN').length ?? null,
          });
        } catch (error) {
          // Só para de pegar lotes: os que já estão em andamento terminam e ficam salvos.
          stop = 'FAILURE';
          failures.push({ batch, error, startedAt });
          await exclusive(async () => {
            await heartbeat.flush();
            await repository.failBatch(lease, batch.id, safeMessage(error));
          });
        }
      };
      const lane = async () => {
        for (let batch = await claim(); batch; batch = await claim()) { try { await convertBatch(batch); } finally { running -= 1; } }
      };
      try {
        const lanes = await Promise.allSettled(Array.from({ length: parallel }, lane));
        const broken = lanes.find((item): item is PromiseRejectedResult => item.status === 'rejected');
        if (broken) throw broken.reason;
      } finally {
        await heartbeat.stop();
      }

      if (failures.length) return await this.resolveFailures({ repository, lease, runId: run.id, input, failures, now });
      const stopped = stop as string | null;
      if (stopped === 'ABORTED') {
        await repository.releaseRunLease(lease);
        return await this.progress(repository, run.id, input.pageCount, 'QUEUED');
      }
      if (stopped === 'SLICE') {
        await repository.releaseRunLease(lease);
        const progress = await this.progress(repository, run.id, input.pageCount, 'CONTINUE', true);
        if (progress.completedBatches === progress.totalBatches) return await this.progress(repository, run.id, input.pageCount);
        return progress;
      }
      if (stopped === 'THROTTLED') {
        await repository.releaseRunLease(lease);
        this.log('knowledge.run.throttled', { run_id: run.id, global_limit: input.slice?.globalLimit, heartbeat_at: now().toISOString() });
        return await this.progress(repository, run.id, input.pageCount, 'THROTTLED', true);
      }

      const refreshed = await repository.findRunProgress(run.id);
      if (!refreshed) throw new Error('Execução de conhecimento desapareceu durante o processamento.');
      if (refreshed.consumedSeconds >= refreshed.pageBudgetSeconds && refreshed.status === 'RUNNING') {
        await repository.finishRun(lease, KnowledgeProcessingRunStatus.PAUSED_TIMEOUT, 'Orçamento acumulado da execução foi atingido.');
      } else if (refreshed.status === 'RUNNING') {
        const pending = refreshed.batches.filter((batch) => batch.status !== 'COMPLETED');
        const exhausted = pending.find((batch) => batch.status === 'FAILED' && batch.attempts >= env.KNOWLEDGE_BATCH_MAX_ATTEMPTS);
        // Só restam lotes sem tentativa: encerra agora, senão a continuação se repetiria sem nunca avançar.
        if (exhausted && pending.every((batch) => batch.status === 'FAILED' && batch.attempts >= env.KNOWLEDGE_BATCH_MAX_ATTEMPTS)) {
          await repository.finishRun(lease, KnowledgeProcessingRunStatus.FAILED, failureMessage(exhausted, null));
        } else await repository.releaseRunLease(lease);
      }
      return await this.progress(repository, run.id, input.pageCount);
    } catch (error) {
      // Falha de um lote é tratada acima. Aqui só chega falha do banco ou da própria API: a execução fica retomável e a fila repete.
      await repository.releaseRunLease(lease).catch(() => undefined);
      throw error;
    }
  }

  /** Uma prova de vida para a execução inteira; o tempo consumido é o de relógio, não a soma dos lotes simultâneos. */
  private startHeartbeat(repository: KnowledgeProcessingRepository, lease: KnowledgeLease, leaseSeconds: number, now: () => Date, exclusive: <T>(action: () => Promise<T>) => Promise<T>) {
    let last = now().getTime();
    let uncommitted = 0;
    let valid = true;
    /** Chamar sempre dentro de `exclusive`. */
    const flush = async () => {
      if (!valid) return false;
      const at = now().getTime();
      const elapsed = Math.max(0, at - last) + uncommitted;
      const wholeSeconds = Math.floor(elapsed / 1000);
      // Queda de rede não prova que o lease foi perdido: tenta de novo na próxima batida. Quem decide é o banco,
      // e a conclusão do lote confere o lease na mesma transação.
      try { valid = await repository.heartbeat(lease, leaseSeconds, wholeSeconds); } catch { return true; }
      if (valid) { last = at; uncommitted = elapsed - wholeSeconds * 1000; }
      return valid;
    };
    const timer = setInterval(() => { void exclusive(flush); }, this.dependencies.heartbeatIntervalMs ?? Math.max(1_000, Math.floor(leaseSeconds * 1000 / 3)));
    return { flush, stop: async () => { clearInterval(timer); await exclusive(async () => undefined); } };
  }

  /** Depois que todos os lotes em andamento terminaram: decide se divide, tenta de novo ou encerra a execução. */
  private async resolveFailures({ repository, lease, runId, input, failures, now }: {
    repository: KnowledgeProcessingRepository; lease: KnowledgeLease; runId: string; input: KnowledgeBatchProcessingInput;
    failures: Array<{ batch: ClaimedBatch; error: unknown; startedAt: number }>; now: () => Date;
  }): Promise<KnowledgeBatchProcessingResult> {
    const afterFailure = await repository.findRunProgress(runId);
    if (afterFailure && afterFailure.consumedSeconds >= afterFailure.pageBudgetSeconds) {
      const { batch } = failures[0]!;
      await repository.finishRun(lease, KnowledgeProcessingRunStatus.PAUSED_TIMEOUT, 'Orçamento acumulado da execução foi atingido; os checkpoints anteriores foram preservados.');
      this.log('knowledge.run.paused_timeout', {
        run_id: runId, batch_id: batch.id, page_start: batch.pageStart, page_end: batch.pageEnd,
        stage: 'document_budget', consumed_seconds: afterFailure.consumedSeconds,
        page_budget_seconds: afterFailure.pageBudgetSeconds, heartbeat_at: now().toISOString(),
      });
      return this.progress(repository, runId, input.pageCount, 'PAUSED_TIMEOUT', true);
    }
    let terminal: { batch: ClaimedBatch; error: unknown } | null = null;
    let waiting = 0;
    for (const { batch, error, startedAt } of failures) {
      if (input.slice && error instanceof CheckpointCommitError) {
        // Se a confirmação chegou a gravar, o lote já está COMPLETED e não há o que devolver.
        await repository.requeueUnstartedBatch(lease, batch.id);
        waiting += 1;
        this.log('knowledge.batch.commit_retry', { run_id: runId, batch_id: batch.id, page_start: batch.pageStart, page_end: batch.pageEnd });
        continue;
      }
      // Entrega cancelada (troca de versão, prazo da fila) também não é falha do lote.
      if ((input.signal?.aborted || (input.slice && CAPACITY_CODES.has(errorCode(error)))) && await repository.requeueUnstartedBatch(lease, batch.id)) {
        waiting += 1;
        this.log('knowledge.batch.waiting_capacity', { run_id: runId, batch_id: batch.id, page_start: batch.pageStart, page_end: batch.pageEnd });
        continue;
      }
      const exhausted = batch.attempts >= env.KNOWLEDGE_BATCH_MAX_ATTEMPTS;
      const code = errorCode(error);
      // The response size limit is directly observed; a generic job exit or
      // exit code 137 alone is not evidence of memory exhaustion. In the
      // large-book path (slice) the job reports specific resource codes, so
      // the interval is split on the first such failure.
      const splitNow = input.slice ? RESOURCE_SPLIT_CODES.has(code) : exhausted && code === 'RESPONSE_TOO_LARGE';
      if (splitNow && batch.pageStart < batch.pageEnd && await repository.splitFailedBatch(lease, batch.id, { requireExhausted: !input.slice })) {
        this.log('knowledge.batch.split', { run_id: runId, batch_id: batch.id,
          page_start: batch.pageStart, page_end: batch.pageEnd,
          error_code: code, attempts: batch.attempts });
        continue;
      }
      if (exhausted) terminal ??= { batch, error };
      this.log('knowledge.batch.failed', {
        run_id: runId, batch_id: batch.id, page_start: batch.pageStart, page_end: batch.pageEnd,
        stage: 'conversion', duration_ms: Math.max(0, now().getTime() - startedAt), retryable: !exhausted,
        error_code: code, heartbeat_at: now().toISOString(),
      });
    }
    if (terminal) {
      await repository.finishRun(lease, KnowledgeProcessingRunStatus.FAILED, failureMessage(terminal.batch, terminal.error));
      return this.progress(repository, runId, input.pageCount, 'FAILED', false);
    }
    await repository.releaseRunLease(lease);
    if (input.signal?.aborted) return this.progress(repository, runId, input.pageCount, 'QUEUED', true);
    return this.progress(repository, runId, input.pageCount, waiting > 0 ? 'THROTTLED' : input.slice ? 'CONTINUE' : 'QUEUED', true);
  }

  private async progress(repository: KnowledgeProcessingRepository, runId: string, pageCount: number, forcedStatus?: KnowledgeBatchProcessingResult['status'], retryable = false): Promise<KnowledgeBatchProcessingResult> {
    const progress = await repository.findRunProgress(runId);
    if (!progress) throw new Error('Execução de conhecimento não encontrada.');
    const completedBatches = progress.batches.filter((batch) => batch.status === 'COMPLETED').length;
    const attemptsTotal = progress.batches.reduce((sum, batch) => sum + batch.attempts, 0);
    const completedPages = progress.batches.filter((batch) => batch.status === 'COMPLETED').reduce((sum, batch) => sum + batch.pageEnd - batch.pageStart + 1, 0);
    return {
      runId,
      status: forcedStatus ?? progress.status,
      attemptsTotal,
      errorMessage: progress.errorMessage ?? null,
      completedPages: Math.min(completedPages, pageCount),
      totalPages: pageCount,
      completedBatches,
      totalBatches: progress.batches.length,
      retryable,
    };
  }

  private log(event: string, fields: Record<string, unknown>) {
    this.dependencies.logger?.(event, { timestamp: new Date().toISOString(), service: 'worker', ...fields });
  }
}

export function createKnowledgeBatchProcessingService(options: {
  fetchImpl?: typeof fetch;
  requestIdFactory?: (input: Parameters<KnowledgeBatchClient['convert']>[0]) => string;
} = {}) {
  if (env.KNOWLEDGE_BATCH_PROCESSING_ENABLED && env.DOCUMENT_PARSER_TRANSPORT !== 'cloud_run_job' && !env.KNOWLEDGE_BATCH_SERVICE_TOKEN?.trim()) {
    throw new Error('KNOWLEDGE_BATCH_SERVICE_TOKEN é obrigatório com processamento em lotes habilitado.');
  }
  return new KnowledgeBatchProcessingService({
    client: new KnowledgeBatchClient({
      baseUrl: env.DOCUMENT_CHUNKER_BASE_URL ?? 'http://127.0.0.1:8080',
      serviceToken: env.KNOWLEDGE_BATCH_SERVICE_TOKEN ?? '',
      requestTimeoutMs: Math.max(env.KNOWLEDGE_BATCH_REQUEST_TIMEOUT_MS, env.KNOWLEDGE_BATCH_TIMEOUT_MS + 30_000)
        + (env.DOCUMENT_PARSER_TRANSPORT === 'cloud_run_job' ? CLOUD_RUN_JOB_QUEUE_WAIT_MS + 60_000 : 0),
      fetchImpl: options.fetchImpl,
      requestIdFactory: options.requestIdFactory,
    }),
  });
}

export function buildArtifactPath(teacherId: string, documentId: string, runId: string, batchKey: string) {
  if (![teacherId, documentId, runId].every(isUuid) || !/^[a-f0-9]{64}$/i.test(batchKey)) throw new Error('Identidade inválida para caminho de checkpoint.');
  return `knowledge-batches/${teacherId}/${documentId}/${runId}/${batchKey}.json`;
}

/** Oscilação do Storage não pode gastar a tentativa de um lote que levou minutos para ser lido. */
async function withStorageRetry(action: () => Promise<void>, delayMs: number) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await action(); } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    }
  }
}

async function verifyStoredArtifact(storage: Storage, path: string, expectedChecksum: string) {
  const downloaded = await storage.download(path);
  if (downloaded.error || !downloaded.data) throw new Error('Checkpoint enviado não pôde ser verificado no Storage.');
  const bytes = Buffer.from(await downloaded.data.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expectedChecksum) throw new Error('Checksum do checkpoint no Storage não confere.');
  return bytes;
}

function validateReusableArtifact(
  bytes: Buffer,
  storedManifest: unknown,
  expected: { documentId: string; runId: string; contentHash: string; configurationHash: string; parserVersion: string; pageStart: number; pageEnd: number; schemaVersion: string },
) {
  let artifact: unknown;
  try { artifact = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('Checkpoint reutilizável não contém JSON válido.'); }
  if (!Array.isArray(artifact) || !artifact.every((entry) => isRecord(entry)
    && typeof entry.path === 'string' && safeArtifactPath(entry.path)
    && typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(entry.sha256)
    && typeof entry.contentBase64 === 'string')) throw new Error('Pacote de checkpoint reutilizável inválido.');
  for (const entry of artifact) {
    const content = Buffer.from(entry.contentBase64 as string, 'base64');
    if (content.toString('base64') !== entry.contentBase64 || createHash('sha256').update(content).digest('hex') !== (entry.sha256 as string).toLowerCase()) {
      throw new Error('Checksum interno do checkpoint reutilizável inválido.');
    }
  }
  if (!isRecord(storedManifest)
    || storedManifest.documentId !== expected.documentId || storedManifest.runId !== expected.runId
    || storedManifest.contentHash !== expected.contentHash || storedManifest.configurationHash !== expected.configurationHash
    || storedManifest.parserVersion !== expected.parserVersion || storedManifest.schemaVersion !== expected.schemaVersion
    || storedManifest.pageStart !== expected.pageStart || storedManifest.pageEnd !== expected.pageEnd
    || !Array.isArray(storedManifest.pages) || storedManifest.pages.length !== expected.pageEnd - expected.pageStart + 1
    || !Array.isArray(storedManifest.files)) throw new Error('Manifest do checkpoint reutilizável diverge da identidade esperada.');
  const seenPages = new Set<number>();
  for (const page of storedManifest.pages) {
    if (!isRecord(page) || typeof page.pageNumber !== 'number' || !Number.isInteger(page.pageNumber)) throw new Error('Cobertura de páginas do checkpoint reutilizável é incompleta ou inválida.');
    const pageNumber = page.pageNumber;
    if (pageNumber < expected.pageStart || pageNumber > expected.pageEnd
      || seenPages.has(pageNumber) || !['CONVERTED', 'VERIFIED_BLANK'].includes(page.status as string)
      || (page.status === 'VERIFIED_BLANK' && (typeof page.blankEvidence !== 'string' || !page.blankEvidence.trim()))) {
      throw new Error('Cobertura de páginas do checkpoint reutilizável é incompleta ou inválida.');
    }
    seenPages.add(pageNumber);
  }
  for (let page = expected.pageStart; page <= expected.pageEnd; page++) if (!seenPages.has(page)) throw new Error('Checkpoint reutilizável possui lacuna de páginas.');
  if (storedManifest.files.length !== artifact.length) throw new Error('Lista de arquivos do manifest diverge do pacote do checkpoint.');
  for (let index = 0; index < artifact.length; index += 1) {
    const file = storedManifest.files[index];
    const packaged = artifact[index];
    if (!isRecord(file) || !isRecord(packaged) || file.path !== packaged.path || file.sha256 !== packaged.sha256) {
      throw new Error('Manifest e pacote do checkpoint reutilizável não correspondem.');
    }
  }
}

function safeArtifactPath(path: string) {
  return path.length > 0 && !path.startsWith('/') && !path.includes('\\') && path.split('/').every((part) => part && part !== '.' && part !== '..');
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }

/** Mensagem final que o professor vê: diz qual(is) página(s) falharam, sem conteúdo do documento. */
function failureMessage(batch: { pageStart: number; pageEnd: number; attempts: number }, error: unknown) {
  const failedPages = error && typeof error === 'object' && 'failedPages' in error && Array.isArray(error.failedPages) ? error.failedPages as number[] : [];
  const where = failedPages.length
    ? `a(s) página(s) ${failedPages.join(', ')}`
    : batch.pageStart === batch.pageEnd ? `a página ${batch.pageStart}` : `as páginas ${batch.pageStart} a ${batch.pageEnd}`;
  return `Não foi possível processar ${where} do livro após ${batch.attempts} tentativa(s). As páginas já processadas foram preservadas; reenvie o arquivo ou remova essa(s) página(s).`;
}

function safeMessage(error: unknown) { return (error instanceof Error ? error.message : 'Falha desconhecida no lote').slice(0, 2000); }
function errorCode(error: unknown) { return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'KNOWLEDGE_BATCH_FAILED'; }
function isUuid(value: string) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
