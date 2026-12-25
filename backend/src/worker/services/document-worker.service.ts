import { createHash, randomUUID } from 'node:crypto';
import { FenceLostError, newFenceToken, runWithEntityFence, acquireEntityFence, releaseEntityFence, renewEntityFence } from '../../core/tasks/domain-fence.js';
import { Prisma } from '@prisma/client';
import { logHeartbeatError } from '../../core/tasks/heartbeat-log.js';
import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';
import { aiModels } from '../../config/ai-models.config.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import {
  findDocumentForProcessing,
  markDocumentProcessing,
  markDocumentPartialSuccess,
  markDocumentReady,
  markDocumentFailed,
  markDocumentNeedsOcr,
  saveDoclingChunks,
  findReusableDoclingChunks,
} from '../../repositories/document-worker.repository.js';
import { ChunkService } from './chunk.service.js';
import { DocumentBlockDetectionService } from './document-block-detection.service.js';
import { DOCUMENT_PROCESSING_VERSION } from '../../repositories/document-processing-job.repository.js';
import { DocumentTextExtractionService } from './document-text-extraction.service.js';
import { EmbeddingService, logDocumentChunkContent } from './embedding.service.js';
import { FlashcardGenerationService } from './flashcard/flashcard-generation.service.js';
import { QuestionExtractionService } from './question-extraction.service.js';
import { TopicProfileGenerationService } from './topic-profile-generation.service.js';
import { extractPdfPagesWithLayout } from './pdf-layout-extraction.service.js';
import {
  appendProcessingStageReport,
  appendProcessingTimeReport,
  formatDuration,
} from './processing-time-report.service.js';
import {
  createDocumentIngestionV3Service,
  type DocumentIngestionV3Service,
} from './document-parser/document-ingestion-v3.service.js';
import { DocChunkerClient, DocChunkerClientError } from './doc-chunker/doc-chunker.client.js';
import { DocChunkerV2Client } from './doc-chunker/doc-chunker-v2.client.js';
import { DocumentVisualAssetRepository } from '../../repositories/document-visual-asset.repository.js';
import { PrismaDocumentParseRunStore } from '../../repositories/document-parser.repository.js';
import { PrismaCloudRunJobLedger } from '../../repositories/cloud-run-job-ledger.repository.js';
import { CAPACITY_CODES, CLOUD_RUN_JOB_QUEUE_WAIT_MS, CloudRunJobFetchAdapter, stableCloudRunJobRequestId } from './document-parser/cloud-run-job-fetch.adapter.js';
import { KnowledgeBatchClient, type KnowledgeInspectResult, type KnowledgeSourceRef } from './doc-chunker/knowledge-batch.client.js';
import { findPagesWithoutText } from './knowledge-pages-without-text.js';
import { pagesWithoutTextWarning } from '../../modules/documents/document-error-message.js';
import { planKnowledgeBatches } from './knowledge-batch-planner.js';
import { PermanentTaskError } from '../../core/tasks/task-queue.js';
import { PrismaDocumentVisualLinkStore } from '../../repositories/document-visual-link.repository.js';
import { DocumentVisualLinkingService } from './document-visual-linking.service.js';
import { DocumentVisualIndexingService } from './document-visual-indexing.service.js';
import { createDocumentPdfPreparationService } from './document-pdf-preparation.runtime.js';
import type { DocumentPdfPreparationService, PreparedOriginal } from './document-pdf-preparation.service.js';
import { buildFullDocumentTextChunks } from './full-document-text-chunker.js';
import { TextNormalizationService } from './text-normalization.service.js';
import {
  createKnowledgeBatchProcessingService,
  type KnowledgeBatchProcessingResult,
} from './knowledge-batch-processing.service.js';
import { KnowledgeGenerationMaterializerService } from './knowledge-generation-materializer.service.js';
import {
  completeDocumentProcessingJob,
  ensureDocumentProcessingJobs,
  failDocumentProcessingJob,
  skipDocumentProcessingJob,
  startDocumentProcessingJob,
  updateDocumentProcessingStage,
  type DocumentProcessingOperation,
} from '../../repositories/document-processing-job.repository.js';

const BUCKET = 'monitor-documents';
export const DOC_CHUNKER_V2_FORMULA_EVIDENCE_VERSION = 'hybrid-v2-formula-evidence-geometry-v2';
export const KNOWLEDGE_PARSER_VERSION = '2.122.0';

export function shouldUseKnowledgeBatchProcessing(tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS', enabled: boolean) {
  return tag === 'KNOWLEDGE_BASE' && enabled;
}

export function buildKnowledgeProfile(batchPages = env.KNOWLEDGE_BATCH_SIZE) {
  const batchTimeoutSeconds = env.KNOWLEDGE_BATCH_TIMEOUT_MS / 1000;
  if (env.KNOWLEDGE_DOC_TIMEOUT_SECONDS >= batchTimeoutSeconds) {
    throw new Error('KNOWLEDGE_DOC_TIMEOUT_SECONDS deve ser menor que KNOWLEDGE_BATCH_TIMEOUT_MS.');
  }
  return {
    // Igual ao parser (knowledge_profile.py). v2: direção das linhas do OCR conferida; lotes v1 não são reaproveitados.
    version: 'knowledge-v2',
    do_ocr: env.KNOWLEDGE_DO_OCR,
    do_formula_enrichment: env.KNOWLEDGE_FORMULA_ENRICHMENT,
    ...(env.KNOWLEDGE_FORMULA_STAGE ? { formula_stage: env.KNOWLEDGE_FORMULA_STAGE } : {}),
    do_table_structure: env.KNOWLEDGE_TABLE_STRUCTURE,
    ocr_scale: env.KNOWLEDGE_OCR_SCALE,
    ...(env.KNOWLEDGE_OCR_CONFIDENCE_POLICY ? {
      ocr_confidence_policy: env.KNOWLEDGE_OCR_CONFIDENCE_POLICY,
      ocr_review_threshold: env.KNOWLEDGE_OCR_REVIEW_THRESHOLD,
    } : {}),
    images_scale: env.KNOWLEDGE_IMAGES_SCALE,
    num_threads: env.KNOWLEDGE_NUM_THREADS,
    batch_pages: batchPages,
    document_timeout_seconds: env.KNOWLEDGE_DOC_TIMEOUT_SECONDS,
    batch_timeout_seconds: batchTimeoutSeconds,
  };
}

/** Matches KnowledgeProfile.digest() from the parser (sorted keys, compact JSON, operational batch timeout excluded). */
export function hashKnowledgeProfile(profile: ReturnType<typeof buildKnowledgeProfile>) {
  const effective = Object.fromEntries(Object.entries(profile)
    .filter(([key]) => key !== 'batch_timeout_seconds')
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  return createHash('sha256').update(canonicalProfileJson(effective)).digest('hex');
}

function canonicalProfileJson(value: unknown, key?: string): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && Number.isInteger(value) && (key?.endsWith('_scale') || key?.endsWith('_seconds') || key === 'ocr_review_threshold')) return `${value}.0`;
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalProfileJson(entry)).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${canonicalProfileJson(entryValue, entryKey)}`).join(',')}}`;
}

export function buildDoclingCacheIdentity(documentId: string, contentHash: string) {
  return {
    chunkerVersion: DOC_CHUNKER_V2_FORMULA_EVIDENCE_VERSION,
    idempotencyKey: createHash('sha256').update([
      documentId, contentHash, 'doc-chunker-v2', DOC_CHUNKER_V2_FORMULA_EVIDENCE_VERSION,
    ].join(':')).digest('hex'),
  };
}

export async function getPdfPageCount(pdfBytes: Uint8Array): Promise<number> {
  // @ts-ignore -- runtime package is provided transitively by pdf-parse in this worker.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as {
    getDocument(input: Record<string, unknown>): { promise: Promise<{ numPages: number; destroy(): Promise<void> }> };
  };
  // Copia antes de entregar ao PDF.js: ele assume a propriedade do buffer
  // (transfer/detach), o que esvaziaria o array usado depois pelo lote.
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes), disableWorker: true, useSystemFonts: true }).promise;
  try { return pdf.numPages; }
  finally { await pdf.destroy().catch(() => undefined); }
}

/** Inspect every page, without retaining or logging extracted text. */
export async function hasPagesWithoutNativeText(pdfBytes: Uint8Array): Promise<boolean> {
  // @ts-ignore -- runtime package is provided transitively by pdf-parse.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs') as {
    getDocument(input: Record<string, unknown>): { promise: Promise<{
      numPages: number;
      getPage(number: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }>; cleanup(): void }>;
      destroy(): Promise<void>;
    }> };
  };
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes), disableWorker: true, useSystemFonts: true }).promise;
  try {
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      try {
        const content = await page.getTextContent();
        if (!content.items.some((item) => item && typeof item === 'object' && 'str' in item
          && typeof item.str === 'string' && item.str.trim().length > 0)) return true;
      } finally { page.cleanup(); }
    }
    return false;
  } finally { await pdf.destroy().catch(() => undefined); }
}

function sanitizeCountMap(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (/^[A-Z0-9_]+$/.test(key) && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
      result[key] = count;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function sanitizeFlashcardOutputSummary(result: unknown): Record<string, Prisma.InputJsonValue> {
  const outputSummary: Record<string, Prisma.InputJsonValue> = {
    durationMs: 0,
    status: 'READY',
  };
  if (!result || typeof result !== 'object' || Array.isArray(result)) return outputSummary;
  const source = result as Record<string, unknown>;
  const summaryKeys = [
    'chunkCount', 'batchCount', 'blockCount', 'typeCounts', 'reviewCount',
    'savedCount', 'duplicateCount', 'questionCount', 'detectedCount',
    'incompleteCount', 'sourceBlockCount', 'candidateCount',
    'generated', 'accepted', 'persisted', 'rejected', 'duplicates', 'failedChunks',
    'attemptedChunks', 'successfulChunks',
    'runId', 'generationId', 'pageCount', 'completedPages', 'totalPages',
    'completedBatches', 'totalBatches', 'assetCount', 'verifiedBlankPages',
    'coveredPages', 'retryable', 'progressStatus',
  ] as const;
  for (const key of summaryKeys) {
    const value = source[key];
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') outputSummary[key] = value;
    else if (value && typeof value === 'object' && key === 'typeCounts') outputSummary[key] = value as Prisma.InputJsonValue;
  }
  if (Array.isArray(source.failedChunksDetail)) {
    outputSummary.failedChunksDetail = source.failedChunksDetail.flatMap((item) => {
      if (!item || typeof item !== 'object') return [];
      const detail = item as Record<string, unknown>;
      return typeof detail.chunkId === 'string' && typeof detail.code === 'string'
        ? [{ chunkId: detail.chunkId, code: detail.code }]
        : [];
    });
  }
  const ineligibleReasons = sanitizeCountMap(source.ineligibleReasons);
  if (ineligibleReasons) outputSummary.ineligibleReasons = ineligibleReasons;
  const rejectedReasons = sanitizeCountMap(source.rejectedReasons);
  if (rejectedReasons) outputSummary.rejectedReasons = rejectedReasons;
  return outputSummary;
}

export function resolveTrackedOperationStatus(result: unknown) {
  const status = result && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>).status
    : undefined;
  return status === 'FAILED' || status === 'PARTIAL_SUCCESS' ? status : 'READY';
}

export function shouldProcessDocumentContent(
  tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS',
) {
  return tag === 'KNOWLEDGE_BASE' || tag === 'QUESTIONS' || tag === 'FLASHCARDS';
}

export function shouldExtractQuestionsForDocument(
  tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS',
) {
  return tag === 'QUESTIONS';
}

export function shouldGenerateTopicProfile(
  tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS',
  topicId: string | null,
) {
  return tag === 'KNOWLEDGE_BASE' && Boolean(topicId);
}

export function resolveDocumentStatus(
  failures: Array<{ operation: DocumentProcessingOperation; error: unknown }>,
  warnings: string[] = [],
) {
  return failures.length > 0 || warnings.length > 0
    ? 'PARTIAL_SUCCESS' as const
    : 'READY' as const;
}

/** Geração concluída sem nenhum cartão (nem duplicado de reprocesso): o documento não pode ficar READY em silêncio. */
export function flashcardsEmptyWarning(result: { status: string; persisted?: number; duplicates?: number }): 'FLASHCARDS_EMPTY' | null {
  return result.status === 'READY' && (result.persisted ?? 0) === 0 && (result.duplicates ?? 0) === 0 ? 'FLASHCARDS_EMPTY' : null;
}

export function shouldGenerateFlashcardsAfterEmbeddings(
  tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS',
  embeddingsSucceeded: boolean,
  readyChunkCount: number,
) {
  return tag === 'FLASHCARDS' && embeddingsSucceeded && readyChunkCount > 0;
}

/**
 * R3 (fencing): ID estável por documento + etapa + conteúdo. Uma reentrega reutiliza a mesma chave de
 * idempotência do disparo do parser (ledger/Cloud Run Job) em vez de criar uma execução nova.
 */
export function stableParserRequestId(documentId: string, stage: string, contentHash: string): string {
  const hex = createHash('sha256').update(`${documentId}\0${stage}\0${contentHash}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const CLOUD_RUN_JOB_TIMEOUT_MS = Math.max(env.DOCUMENT_PARSER_REQUEST_TIMEOUT_MS, env.KNOWLEDGE_BATCH_REQUEST_TIMEOUT_MS, env.KNOWLEDGE_BATCH_TIMEOUT_MS + 30_000);
/**
 * Até quando pegar lote novo nesta entrega: o pior caso de um lote (fila + execução) precisa caber nos 30 min do Cloud
 * Tasks. Só encurta a fatia, nunca impede o primeiro lote: sem ele o material não andaria.
 */
export function largeSliceMaxMs(input: { configuredMs: number; batchTimeoutMs: number; elapsedMs: number }) {
  const room = 30 * 60_000 - CLOUD_RUN_JOB_QUEUE_WAIT_MS - input.batchTimeoutMs - 2 * 60_000 - input.elapsedMs;
  return Math.max(1, Math.min(input.configuredMs, room));
}

export type DocumentWorkerContext = {
  jobId?: string;
  attempt?: number;
  /** Não haverá outra tentativa: poucas figuras sem descrição deixam de segurar o livro. */
  finalAttempt?: boolean;
  /** Abortado quando o lease da entrega (Cloud Tasks) deixa de estar garantido; checado antes de cada gravação. */
  signal?: AbortSignal;
  /** Token de fencing de domínio (ver core/tasks/domain-fence.ts). */
  fenceToken?: string;
  /** Última tentativa: grava a falha final dentro do fence (dono antigo não sobrescreve o novo). */
  onFinalFailure?: (error: unknown) => Promise<unknown>;
};

type KnowledgeWorkerOutcome = Omit<KnowledgeBatchProcessingResult, 'status'> & {
  status: 'READY' | 'PARTIAL_SUCCESS' | 'FAILED';
  progressStatus?: string;
  generationId?: string;
  chunkCount?: number;
  assetCount?: number;
  /** Páginas só com imagem: publicadas, mas avisadas ao professor. */
  pagesWithoutText?: number[];
};

type ProcessingDocument = NonNullable<Awaited<ReturnType<typeof findDocumentForProcessing>>>;

type LargeKnowledgeOriginal = Pick<PreparedOriginal, 'provider' | 'bucket' | 'objectKey' | 'generation' | 'sizeBytes'> & { sha256: string | null };

/** Recusa definitiva para livro grande fora da base de conhecimento (mensagem mostrada ao professor). */
export const LARGE_BOOK_NOT_KNOWLEDGE_BASE_MESSAGE = 'Livros grandes (acima de 50 MB) só podem ser enviados como base de conhecimento. Reenvie o arquivo como base de conhecimento ou divida-o em partes menores.';
export const LARGE_BOOK_DISABLED_MESSAGE = 'O processamento de livros grandes está desativado neste ambiente. Tente novamente mais tarde ou envie um arquivo de até 50 MB.';

/** Chave da continuação: única no tempo porque lotes concluídos/total nunca diminuem e tentativas só crescem. */
export function largeBookContinuationKey(result: Pick<KnowledgeBatchProcessingResult, 'runId' | 'completedBatches' | 'totalBatches' | 'attemptsTotal' | 'status'>, now = Date.now(), throttleSeconds = 60) {
  const base = `kb-${result.runId}-${result.completedBatches}-${result.totalBatches}-${result.attemptsTotal}`;
  // THROTTLED e QUEUED podem não ter avançado nada: um balde de tempo evita que a chave repetida seja descartada pela fila.
  return result.status === 'THROTTLED' || result.status === 'QUEUED' ? `${base}-t${Math.floor(now / (Math.max(1, throttleSeconds) * 1000))}` : base;
}

/** Esperas por vaga na contagem de páginas (de 1 a 9 min cada) antes de desistir: até perto de 4 h. */
export const MAX_INSPECTION_WAITS = 25;

/**
 * Lê o nome da tarefa: `<id>_process_reprocess-<momento>[-espera-<n>]-<hash>` no Cloud Tasks, com dois-pontos e sem hash no BullMQ.
 * A chave de reinício é a mesma em todas as esperas por vaga do mesmo pedido.
 */
export function parseDocumentJobId(documentId: string, jobId: string | undefined): { restartKey?: string; waits: number } {
  if (!jobId?.includes(documentId)) return { waits: 0 };
  const rest = jobId.replace(documentId, '');
  const moment = rest.match(/^(?:[_:]process[_:])?reprocess--?(\d+)/)?.[1];
  const wait = rest.match(/-espera-(\d+)(?:-[0-9a-f]{16})?$/)?.[1];
  return { ...(moment ? { restartKey: `reprocess-${documentId}-${moment}` } : {}), waits: wait ? Number(wait) : 0 };
}

export type DocumentWorkerServiceDependencies = {
  /** Livro grande: inspeção leve do original por referência (sem baixar o PDF no worker). */
  knowledgeInspector?: { inspect(input: { documentId: string; requestId: string; source: KnowledgeSourceRef; signal?: AbortSignal }): Promise<KnowledgeInspectResult> };
  /** Livro grande: reenfileira a próxima fatia (chave idempotente + atraso). */
  enqueueContinuation?: (documentId: string, generation: string, delaySeconds: number) => Promise<unknown>;
  originalRefEnabled?: boolean;
  allDocumentsInBatches?: boolean;
  conversionEnabled?: boolean;
  pdfPreparation?: Pick<DocumentPdfPreparationService, 'toPdfBytes' | 'convertOriginal' | 'promoteToOriginal'>;
  documentIngestionV3Service?: DocumentIngestionV3Service | null;
  flashcardGenerationService?: Pick<FlashcardGenerationService, 'processDocument'>;
  flashcardConcurrency?: number;
  docChunkerClient?: Pick<DocChunkerClient, 'chunk'>;
  docChunkerV2Client?: Pick<DocChunkerV2Client, 'chunkWithAssets'>;
  documentVisualAssetRepository?: Pick<DocumentVisualAssetRepository, 'persistVisualParseRun'>;
  documentVisualLinkingService?: Pick<DocumentVisualLinkingService, 'linkVisualAssetsToChunks'>;
  documentVisualIndexingService?: Pick<DocumentVisualIndexingService, 'describeAndIndexAsset'>;
  saveDoclingChunks?: typeof saveDoclingChunks;
  knowledgeBatchProcessingService?: Pick<ReturnType<typeof createKnowledgeBatchProcessingService>, 'process'>;
  knowledgeGenerationMaterializer?: Pick<KnowledgeGenerationMaterializerService, 'materializeAndPublish'>;
  countPdfPages?: (pdfBytes: Uint8Array) => Promise<number>;
  knowledgeBatchProcessingEnabled?: boolean;
  /** PDFs comuns em lotes; exige também knowledgeBatchProcessingEnabled. */
  smallPdfBatchEnabled?: boolean;
  /** Fencing de domínio. Injetado pelas raízes de composição (worker.ts e rotas internas); ausente = comportamento legado. */
  entityFence?: DocumentEntityFence;
};

export type DocumentEntityFence = {
  acquire(documentId: string, token: string): Promise<boolean>;
  release(documentId: string, token: string): Promise<unknown>;
  /** Prova de vida periódica; false = token substituído (outro dono). */
  renew?(documentId: string, token: string): Promise<boolean>;
  /** Intervalo da prova de vida (padrão 5 min, bem abaixo do prazo do reconciliador). */
  renewIntervalMs?: number;
};

export class DocumentWorkerService {
  /** Falha final gravada sob o fence via context.onFinalFailure (ver handlers.ts). */
  readonly handlesFinalFailure = true;
  private readonly entityFence?: DocumentEntityFence;
  private readonly documentIngestionV3Service: DocumentIngestionV3Service | null;
  private readonly flashcardGenerationService: Pick<FlashcardGenerationService, 'processDocument'>;
  private readonly flashcardConcurrency: number;
  private readonly docChunkerClient: Pick<DocChunkerClient, 'chunk'> | null;
  private readonly docChunkerV2Client: Pick<DocChunkerV2Client, 'chunkWithAssets'> | null;
  private readonly documentVisualAssetRepository: Pick<DocumentVisualAssetRepository, 'persistVisualParseRun'> | null;
  private readonly documentVisualLinkingService: Pick<DocumentVisualLinkingService, 'linkVisualAssetsToChunks'> | null;
  private readonly documentVisualIndexingService: Pick<DocumentVisualIndexingService, 'describeAndIndexAsset'> | null;
  private readonly saveDoclingChunks: typeof saveDoclingChunks;
  private readonly knowledgeBatchProcessingService?: Pick<ReturnType<typeof createKnowledgeBatchProcessingService>, 'process'>;
  private readonly knowledgeGenerationMaterializer?: Pick<KnowledgeGenerationMaterializerService, 'materializeAndPublish'>;
  private readonly countPdfPages: (pdfBytes: Uint8Array) => Promise<number>;
  private readonly knowledgeBatchProcessingEnabled: boolean;
  private readonly smallPdfBatchEnabled: boolean;
  private readonly cloudRunJobFetch?: CloudRunJobFetchAdapter;
  private readonly parserFetch?: typeof fetch;
  private readonly knowledgeInspector?: DocumentWorkerServiceDependencies['knowledgeInspector'];
  private readonly enqueueContinuation?: DocumentWorkerServiceDependencies['enqueueContinuation'];
  private readonly originalRefEnabled: boolean;
  private readonly allDocumentsInBatches: boolean;
  private readonly conversionEnabled: boolean;
  private readonly pdfPreparation: NonNullable<DocumentWorkerServiceDependencies['pdfPreparation']>;

  constructor(
    private readonly chunkService = new ChunkService(),
    private readonly documentTextExtractionService = new DocumentTextExtractionService(),
    private readonly documentBlockDetectionService = new DocumentBlockDetectionService(),
    private readonly embeddingService = new EmbeddingService(),
    private readonly questionExtractionService = new QuestionExtractionService(),
    private readonly topicProfileGenerationService = new TopicProfileGenerationService(),
    dependencies: DocumentWorkerServiceDependencies = {},
  ) {
    if (env.DOCUMENT_PARSER_TRANSPORT === 'cloud_run_job') {
      this.cloudRunJobFetch = new CloudRunJobFetchAdapter({
        project: env.CLOUD_RUN_JOB_PROJECT ?? env.GOOGLE_CLOUD_PROJECT!, region: env.CLOUD_RUN_JOB_REGION!, job: env.CLOUD_RUN_JOB_NAME!,
        inputBucket: env.CLOUD_RUN_JOB_INPUT_BUCKET!, outputBucket: env.CLOUD_RUN_JOB_OUTPUT_BUCKET!,
        imageDigest: env.CLOUD_RUN_JOB_IMAGE_DIGEST!, enableOcr: env.CLOUD_RUN_JOB_ENABLE_OCR,
        pollIntervalMs: env.CLOUD_RUN_JOB_POLL_INTERVAL_MS,
        keyPrefix: env.CLOUD_RUN_JOB_KEY_PREFIX,
        timeoutMs: CLOUD_RUN_JOB_TIMEOUT_MS,
        queueWaitMs: CLOUD_RUN_JOB_QUEUE_WAIT_MS,
        ledger: new PrismaCloudRunJobLedger(),
        logger: (event, fields) => console.log(event, fields),
        sourceBucket: env.DOCUMENT_ORIGINALS_BUCKET,
        maxSourceBytes: env.LARGE_DOCUMENT_UPLOAD_MAX_BYTES,
      });
    }
    this.parserFetch = this.cloudRunJobFetch?.fetch;
    const parserFetch = this.parserFetch;
    const parserBaseUrl = this.cloudRunJobFetch ? 'http://cloud-run-job.internal' : env.DOCUMENT_PARSER_BASE_URL;
    const chunkerBaseUrl = this.cloudRunJobFetch ? parserBaseUrl : env.DOCUMENT_CHUNKER_BASE_URL ?? env.DOCUMENT_PARSER_BASE_URL;
    if (env.DOCUMENT_INGESTION_V3_ENABLED && !env.DOCUMENT_PARSER_BASE_URL && !dependencies.documentIngestionV3Service) {
      if (!this.cloudRunJobFetch) console.log('Shadow parser V3 desativado: DOCUMENT_PARSER_BASE_URL nao foi configurado', {
        event: 'monitor.document_ingestion_v3_missing_base_url',
      });
    }
    this.documentIngestionV3Service = dependencies.documentIngestionV3Service
      ?? (env.DOCUMENT_INGESTION_V3_ENABLED && (parserBaseUrl || this.cloudRunJobFetch)
        ? createDocumentIngestionV3Service({ parserBaseUrl, fetchImpl: parserFetch })
        : null);
    this.flashcardGenerationService = dependencies.flashcardGenerationService ?? new FlashcardGenerationService();
    this.flashcardConcurrency = dependencies.flashcardConcurrency ?? aiModels.flashcardGenerationConcurrency;
    this.docChunkerClient = dependencies.docChunkerClient
      ?? (chunkerBaseUrl
        ? new DocChunkerClient({
          baseUrl: chunkerBaseUrl,
          requestTimeoutMs: env.DOCUMENT_CHUNKER_REQUEST_TIMEOUT_MS,
          maxResponseBytes: env.DOCUMENT_CHUNKER_MAX_RESPONSE_BYTES,
          fetchImpl: this.parserFetch,
          requestIdFactory: this.cloudRunJobFetch ? (input) => stableCloudRunJobRequestId('chunk-v1', input.documentId, input.expectedSha256) : undefined,
          logger: (event, payload) => console.log(event, payload),
        }) : null);
    this.docChunkerV2Client = dependencies.docChunkerV2Client
      ?? (chunkerBaseUrl
        ? new DocChunkerV2Client({
          baseUrl: chunkerBaseUrl,
          requestTimeoutMs: null,
          maxResponseBytes: env.DOCUMENT_CHUNKER_MAX_RESPONSE_BYTES,
          fetchImpl: parserFetch,
          requestIdFactory: this.cloudRunJobFetch ? (input) => stableCloudRunJobRequestId('chunk-v2', input.documentId, input.expectedSha256) : undefined,
          logger: (event, payload) => console.log(event, payload),
        }) : null);
    this.documentVisualAssetRepository = dependencies.documentVisualAssetRepository
      ?? new DocumentVisualAssetRepository();
    this.documentVisualLinkingService = dependencies.documentVisualLinkingService
      ?? new DocumentVisualLinkingService(new PrismaDocumentVisualLinkStore(), (event, fields) => console.log(event, fields));
    this.documentVisualIndexingService = dependencies.documentVisualIndexingService
      ?? (env.DOCUMENT_VISUAL_ASSETS_ENABLED ? new DocumentVisualIndexingService() : null);
    this.saveDoclingChunks = dependencies.saveDoclingChunks ?? saveDoclingChunks;
    this.knowledgeBatchProcessingService = dependencies.knowledgeBatchProcessingService;
    this.knowledgeGenerationMaterializer = dependencies.knowledgeGenerationMaterializer;
    this.countPdfPages = dependencies.countPdfPages ?? getPdfPageCount;
    this.knowledgeBatchProcessingEnabled = dependencies.knowledgeBatchProcessingEnabled ?? env.KNOWLEDGE_BATCH_PROCESSING_ENABLED;
    this.smallPdfBatchEnabled = dependencies.smallPdfBatchEnabled ?? env.KNOWLEDGE_SMALL_PDF_BATCH_ENABLED;
    this.entityFence = dependencies.entityFence;
    this.originalRefEnabled = dependencies.originalRefEnabled ?? env.KNOWLEDGE_ORIGINAL_REF_ENABLED;
    this.allDocumentsInBatches = dependencies.allDocumentsInBatches ?? env.KNOWLEDGE_ALL_DOCUMENTS_IN_BATCHES;
    this.conversionEnabled = dependencies.conversionEnabled ?? env.DOCUMENT_CONVERSION_ENABLED;
    this.pdfPreparation = dependencies.pdfPreparation ?? createDocumentPdfPreparationService();
    this.knowledgeInspector = dependencies.knowledgeInspector ?? (this.cloudRunJobFetch ? new KnowledgeBatchClient({
      baseUrl: 'http://cloud-run-job.internal',
      serviceToken: env.KNOWLEDGE_BATCH_SERVICE_TOKEN ?? '',
      // Folga sobre o adaptador: quem sabe se o job está na fila ou parado é ele.
      requestTimeoutMs: Math.min(env.DOCUMENT_PARSER_REQUEST_TIMEOUT_MS, 10 * 60_000) + CLOUD_RUN_JOB_QUEUE_WAIT_MS + 60_000,
      fetchImpl: this.parserFetch,
    }) : undefined);
    this.enqueueContinuation = dependencies.enqueueContinuation ?? (async (documentId, generation, delaySeconds) => {
      // Import tardio: evita ciclo worker -> fila -> rotas internas -> worker.
      const [{ getTaskQueue }, { enqueueDocument }] = await Promise.all([import('../../core/tasks/index.js'), import('../../core/tasks/producer.js')]);
      return enqueueDocument(getTaskQueue(), documentId, generation, delaySeconds);
    });
  }

  /** R1: adquire o token do documento e executa todas as gravações dos repositórios sob o fence (contexto assíncrono). */
  async process(documentId: string, context: DocumentWorkerContext = {}) {
    const runWithFinalFailure = async () => {
      try {
        return await this.processUnfenced(documentId, context);
      } catch (error) {
        if (context.onFinalFailure && !context.signal?.aborted && !(error instanceof FenceLostError)) await context.onFinalFailure(error);
        throw error;
      }
    };
    if (!this.entityFence) return runWithFinalFailure();
    const token = context.fenceToken ?? newFenceToken();
    context.signal?.throwIfAborted();
    if (!(await this.entityFence.acquire(documentId, token))) return runWithFinalFailure();
    const fence = this.entityFence;
    // Se outro dono assumiu (renew=false), aborta o processamento para cortar também os efeitos externos.
    const lost = new AbortController();
    const heartbeat = fence.renew ? setInterval(() => {
      void fence.renew!(documentId, token).then((alive) => {
        if (alive === false && !lost.signal.aborted) lost.abort(new FenceLostError('monitor_documents', documentId));
      }).catch((error) => logHeartbeatError('documents.fence_renew_failed', { documentId }, error));
    }, fence.renewIntervalMs ?? 5 * 60_000) : undefined;
    const signal = context.signal ? AbortSignal.any([context.signal, lost.signal]) : lost.signal;
    try {
      return await runWithEntityFence('monitor_documents', documentId, token, async () => {
        try {
          return await this.processUnfenced(documentId, { ...context, signal, fenceToken: token });
        } catch (error) {
          // Dentro do fence: markDocumentFailed passa por fencedWrite e falha com FenceLostError se outro dono assumiu.
          if (lost.signal.aborted) throw lost.signal.reason;
          if (context.onFinalFailure && !context.signal?.aborted && !(error instanceof FenceLostError)) await context.onFinalFailure(error);
          throw error;
        }
      });
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      await fence.release(documentId, token).catch(() => undefined);
    }
  }

  private async processUnfenced(documentId: string, context: DocumentWorkerContext = {}) {
    const startedAt = Date.now();
    const nonBlockingFailures: Array<{ operation: DocumentProcessingOperation; error: unknown }> = [];
    const processingWarnings: string[] = [];

    console.log('Worker iniciou o processamento do documento', {
      event: 'monitor.document_processing_started',
      documentId,
      jobId: context.jobId,
      attempt: context.attempt,
    });

    let document;
    try {
      document = await findDocumentForProcessing(documentId);
    } catch (error) {
      if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
      console.log('Falha ao buscar documento para processamento', {
        event: 'monitor.document_lookup_failed',
        documentId,
        durationMs: Date.now() - startedAt,
        error,
      });
      throw error;
    }

    if (!document) {
      console.log('Job ignorado: documento nao encontrado', {
        event: 'monitor.document_job_missing',
        documentId,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    if (document.tag === 'VIDEO_TRANSCRIPT') {
      // Transcrições de vídeo são indexadas pelo pipeline de vídeo (index-video-transcript); nunca passam por parser/OCR de PDF.
      console.log('Job ignorado: documento de transcrição de vídeo', {
        event: 'monitor.document_job_video_transcript_skipped',
        documentId,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    await ensureDocumentProcessingJobs(document.id);
    const track = <T>(
      operation: DocumentProcessingOperation,
      action: () => Promise<T>,
      inputSnapshot?: Prisma.InputJsonValue,
    ) => this.runTrackedOperation(document.id, operation, action, inputSnapshot, context);
    try {
      context.signal?.throwIfAborted();
      await markDocumentProcessing(document.id);
    } catch (error) {
      if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
      console.log('Falha ao marcar documento como PROCESSING', {
        event: 'monitor.document_processing_status_failed',
        documentId: document.id,
        durationMs: Date.now() - startedAt,
        error,
      });
      throw error;
    }

    try {
      if (document.originalObject) {
        // Livro grande: o worker nunca baixa storagePath (que aponta para a cópia de leitura); o job lê o original por referência.
        await this.processLargeKnowledgeDocument(document, context, startedAt);
        return;
      }
      const { data, error } = await this.measureStage(
        document.id,
        'DOWNLOAD_DOCUMENT',
        () => supabaseAdmin.storage.from(BUCKET).download(document.storagePath),
        context,
        { storagePath: document.storagePath },
      );
      if (error || !data) throw new Error(error?.message || 'Arquivo nao encontrado no storage.');
      const receivedBytes = new Uint8Array(await data.arrayBuffer());
      const pdfBytes = !this.conversionEnabled ? receivedBytes : await this.measureStage(document.id, 'CONVERT_TO_PDF', () => this.pdfPreparation.toPdfBytes(document!, receivedBytes), context, { mimeType: document.mimeType });
      // Daqui em diante o leitor recebe PDF: nome e tipo precisam combinar com os bytes.
      if (pdfBytes !== receivedBytes) Object.assign(document, { mimeType: 'application/pdf', originalName: `${document.originalName}.pdf` });
      if (document.tag === 'KNOWLEDGE_BASE' && this.allDocumentsInBatches) {
        // Material comum entra no mesmo caminho dos livros: lotes retomáveis, OCR e fórmulas, sem limite de tempo por arquivo.
        const teacherId = await this.requireDocumentTeacher(document);
        const original = await this.measureStage(document.id, 'STORE_ORIGINAL', () => this.pdfPreparation.promoteToOriginal(document!, pdfBytes, teacherId), context);
        await this.processLargeKnowledgeDocument({ ...document, originalObject: original }, context, startedAt);
        return;
      }
      const contentHash = createHash('sha256').update(pdfBytes).digest('hex');

      // Livro grande já saiu acima. Sem a opção própria, o PDF comum segue o caminho de sempre, sem nem contar páginas.
      const batchEligible = shouldUseKnowledgeBatchProcessing(document.tag, this.knowledgeBatchProcessingEnabled && this.smallPdfBatchEnabled);
      const measuredPageCount = batchEligible
        ? await this.measureStage(
          document.id,
          'COUNT_PDF_PAGES',
          () => this.countPdfPages(pdfBytes),
          context,
          { contentHash },
        ) : null;
      if (batchEligible && (!Number.isInteger(measuredPageCount) || (measuredPageCount ?? 0) < 1)) {
        throw new Error('O PDF não possui páginas válidas para processamento em lotes.');
      }
      const needsBatch = measuredPageCount !== null && (measuredPageCount >= env.KNOWLEDGE_BATCH_MIN_PAGES
        || await hasPagesWithoutNativeText(pdfBytes));
      if (measuredPageCount !== null && needsBatch) {
        const pageCount = measuredPageCount;
        if (!Number.isInteger(pageCount) || pageCount < 1) throw new Error('O PDF não possui páginas válidas para processamento em lotes.');
        const tenant = await prisma.monitorDocument.findFirst({
          where: { id: document.id, monitorId: document.monitorId },
          select: { teacherId: true },
        });
        if (!tenant) throw new Error('Documento não pertence ao monitor esperado para o processamento da base.');
        const profile = buildKnowledgeProfile(env.KNOWLEDGE_BATCH_SIZE);
        const configurationHash = hashKnowledgeProfile(profile);
        const batchProcessor = this.knowledgeBatchProcessingService ?? createKnowledgeBatchProcessingService({
          fetchImpl: this.parserFetch,
          requestIdFactory: this.cloudRunJobFetch ? (input) => stableCloudRunJobRequestId('batch', input.documentId, input.runId, input.pageStart.toString(), input.pageEnd.toString(), input.configurationHash) : undefined,
        });
        const materializer = this.knowledgeGenerationMaterializer ?? new KnowledgeGenerationMaterializerService();

        const { restartKey } = parseDocumentJobId(document.id, context.jobId);
        const outcome = await track('CREATE_RETRIEVAL_CHUNKS', async (): Promise<KnowledgeWorkerOutcome> => {
          context.signal?.throwIfAborted();
          const processing = await batchProcessor.process({
            documentId: document.id,
            teacherId: tenant.teacherId,
            monitorId: document.monitorId,
            contentHash,
            configurationHash,
            parserVersion: KNOWLEDGE_PARSER_VERSION,
            profile,
            pageCount,
            fileName: document.originalName,
            mimeType: document.mimeType,
            fileBytes: pdfBytes,
            owner: `${context.jobId ?? document.id}:${context.attempt ?? 1}:${randomUUID()}`,
            ...(restartKey ? { explicitRestartKey: restartKey } : {}),
          });

          return this.resolveKnowledgeOutcome(processing, document, tenant.teacherId, materializer, context.finalAttempt);
        }, {
          contentHash,
          configurationHash,
          parserVersion: KNOWLEDGE_PARSER_VERSION,
          pageCount,
          profile,
        });

        if (outcome.status !== 'READY') {
          throw new Error(`KNOWLEDGE_BATCH_PROCESSING_${outcome.status}: run=${outcome.runId}, páginas=${outcome.completedPages}/${outcome.totalPages}, lotes=${outcome.completedBatches}/${outcome.totalBatches}.`);
        }

        await this.publishKnowledgeReady(document, outcome, pageCount, context, startedAt);
        return;
      }

      let visualParseRunId: string | null = null;
      const visualAssetsRequired = (document.tag === 'QUESTIONS' && Boolean(this.docChunkerV2Client && this.documentVisualAssetRepository))
        || (document.tag === 'KNOWLEDGE_BASE' && env.DOCUMENT_VISUAL_ASSETS_ENABLED);

      let doclingChunksPersisted = false;
      let doclingFallbackOccurred = false;
      if ((shouldUseDocChunker(document.tag, env.DOCUMENT_TEXT_SOURCE) && Boolean(this.docChunkerClient || this.docChunkerV2Client))
          || (shouldParseVisualAssets(document.tag, env.DOCUMENT_VISUAL_ASSETS_ENABLED) && document.tag === 'KNOWLEDGE_BASE')) {
        if (!this.docChunkerClient && !this.docChunkerV2Client) throw new Error('DOCUMENT_CHUNKER_BASE_URL não configurada.');
        try {
          const result = await track('CREATE_RETRIEVAL_CHUNKS', async () => {
            const cacheIdentity = buildDoclingCacheIdentity(document.id, contentHash);
            const reusable = await findReusableDoclingChunks(document.id, contentHash, cacheIdentity.chunkerVersion);
            const parseRunStore = visualAssetsRequired ? new PrismaDocumentParseRunStore() : null;
            const visualRunKey = visualAssetsRequired
              ? cacheIdentity.idempotencyKey
              : null;
            const visualRun = visualRunKey ? await parseRunStore!.findByIdempotencyKey(visualRunKey) : null;
            if (reusable.reusable && (!visualAssetsRequired
                || visualRun?.status === 'COMPLETED' || visualRun?.status === 'COMPLETED_WITH_WARNINGS')) {
              if (document.tag === 'QUESTIONS') {
                const chunks = reusable.chunks.map((chunk) => ({
                  pages: Array.isArray(chunk.pages) ? chunk.pages.filter((page): page is number => typeof page === 'number') : [],
                  text: chunk.content,
                }));
                const { coverage, warnings } = resolveReusableQuestionCoverage(visualRun?.metrics, chunks);
                const verified = coverage && visualRun?.status === 'COMPLETED'
                  && await verifyQuestionCoverageFromPdf(pdfBytes, coverage.pageCount, chunks);
                processingWarnings.push(...warnings.filter((warning) => !verified || warning !== 'QUESTIONS_TEXT_COVERAGE_UNVERIFIED'));
                if (verified) {
                  console.log('Cobertura do texto nativo de QUESTIONS confirmada no PDF.', {
                    event: 'monitor.questions_native_text_coverage_verified', documentId: document.id, pageCount: coverage.pageCount, reused: true,
                  });
                } else {
                  console.warn('Reuso Docling QUESTIONS sem cobertura de texto confirmada.', {
                    event: 'monitor.questions_text_coverage_unverified', documentId: document.id,
                    coverageMode: coverage ? 'PAGE_PRESENCE_ONLY' : 'REFERENCE_UNAVAILABLE',
                    coveredPages: coverage?.coveredPages ?? null, pageCount: coverage?.pageCount ?? null,
                    pagesWithoutText: coverage?.pagesWithoutText ?? null,
                    pagesWithoutTextWithVisualAssets: coverage?.pagesWithoutTextWithVisualAssets ?? null,
                    pagesWithoutTextUnclassified: coverage?.pagesWithoutTextUnclassified ?? null,
                  });
                }
              }
              if (visualAssetsRequired && visualRun) {
                visualParseRunId = visualRun.parseRunId;
                await this.documentVisualLinkingService?.linkVisualAssetsToChunks(
                  visualRun.parseRunId, reusable.chunks.map((chunk) => ({
                    id: chunk.id, text: chunk.content,
                    pages: Array.isArray(chunk.pages) ? chunk.pages.filter((page): page is number => typeof page === 'number') : [],
                    provenance: normalizeVisualProvenance(chunk.provenance),
                  })),
                );
              }
              return { chunkCount: reusable.chunkCount, reused: true };
            }
            const requestId = stableParserRequestId(document.id, 'CREATE_RETRIEVAL_CHUNKS', contentHash);
            context.signal?.throwIfAborted();
            await updateDocumentProcessingStage(document.id, 'CREATE_RETRIEVAL_CHUNKS', 'DOC_CHUNKER_HTTP', requestId, env.DOCUMENT_CHUNKER_REQUEST_TIMEOUT_MS);
            const input = {
              documentId: document.id, expectedSha256: contentHash,
              fileName: document.originalName, mimeType: document.mimeType, fileBytes: pdfBytes,
              requestId,
            };
            let parsed: {
              doc_hash: string; engine: 'docling'; tokenizer_id: string; chunker_version: string;
              page_count: number; chunks: Array<{
                index: number; text: string; raw_text: string; headings: string[]; pages: number[];
                type: 'text' | 'table' | 'formula' | 'mixed'; tokens: number; provenance: Array<Record<string, unknown>>;
                formulaEvidence?: Array<{ pageNumber: number; itemRef: string; bbox: number[] | null; originalText: string | null; enrichedText: string }>;
                inlineFormulaEvidence?: Array<{ pageNumber: number; itemRef: string; bbox: number[] | null; baseText: string; raisedText: string; normalizedText: string; sourceText: string; evidenceSource: 'PDF_CHARACTER_GEOMETRY'; heightRatio: number; raiseRatio: number }>;
              }>;
            };
            let parserWarningCount = 0;
            let parserVisualAssetPages: number[] = [];
            let visualResult: Awaited<ReturnType<DocChunkerV2Client['chunkWithAssets']>> | null = null;
            if (visualAssetsRequired) {
              if (!this.docChunkerV2Client || !this.documentVisualAssetRepository) {
                throw new Error('A extração visual foi ativada sem cliente v2 ou persistência de assets configurados.');
              }
              visualResult = await this.docChunkerV2Client.chunkWithAssets(input);
              parserWarningCount = visualResult.warnings.length;
              parserVisualAssetPages = visualResult.assets.map((asset) => asset.pageNumber);
              parsed = {
                doc_hash: visualResult.docHash, engine: visualResult.engine,
                tokenizer_id: visualResult.tokenizerId, chunker_version: visualResult.chunkerVersion,
                page_count: visualResult.pageCount, chunks: visualResult.chunks,
              };
            } else {
              if (!this.docChunkerClient) throw new Error('DOCUMENT_CHUNKER_BASE_URL não configurada.');
              const legacyResult = await this.docChunkerClient.chunk(input);
              parsed = {
                doc_hash: legacyResult.doc_hash, engine: legacyResult.engine,
                tokenizer_id: legacyResult.tokenizer_id, chunker_version: legacyResult.chunker_version,
                page_count: legacyResult.page_count, chunks: legacyResult.chunks,
              };
            }
            if (document.tag === 'QUESTIONS') {
              const coverage = assertQuestionParserPageCoverage(parsed.page_count, parsed.chunks, { visualAssetPages: parserVisualAssetPages });
              const verified = coverage.pagesWithoutText.length === 0
                && await verifyQuestionCoverageFromPdf(pdfBytes, coverage.pageCount, parsed.chunks);
              if (!verified) processingWarnings.push('QUESTIONS_TEXT_COVERAGE_UNVERIFIED');
              if (coverage.pagesWithoutText.length) processingWarnings.push('QUESTIONS_PAGES_WITHOUT_TEXT');
              if (coverage.pagesWithoutTextUnclassified.length) processingWarnings.push('QUESTIONS_PAGE_TEXT_UNCLASSIFIED');
              const emptyTextChunkCount = parsed.chunks.filter((chunk) => !(chunk.raw_text ?? chunk.text).trim()).length;
              if (emptyTextChunkCount) {
                processingWarnings.push('QUESTIONS_EMPTY_TEXT_CHUNKS_OMITTED');
                parsed.chunks = parsed.chunks.filter((chunk) => (chunk.raw_text ?? chunk.text).trim().length > 0);
              }
              if (parserWarningCount > 0) {
                processingWarnings.push('QUESTIONS_PARSER_WARNINGS');
              }
              if (verified) {
                console.log('Cobertura do texto nativo de QUESTIONS confirmada no PDF.', {
                  event: 'monitor.questions_native_text_coverage_verified', documentId: document.id, pageCount: coverage.pageCount, reused: false,
                });
              } else {
                console.warn('Docling QUESTIONS sem cobertura de texto confirmada.', {
                  event: 'monitor.questions_text_coverage_unverified', documentId: document.id,
                  coverageMode: 'PAGE_PRESENCE_ONLY', coveredPages: coverage.coveredPages, pageCount: coverage.pageCount,
                  pagesWithoutText: coverage.pagesWithoutText,
                  pagesWithoutTextWithVisualAssets: coverage.pagesWithoutTextWithVisualAssets,
                  pagesWithoutTextUnclassified: coverage.pagesWithoutTextUnclassified,
                  emptyTextChunkCount,
                });
              }
            }
            logDocumentChunkContent({
              enabled: env.DOCUMENT_EXTRACTION_CONTENT_LOG_ENABLED,
              maxChars: env.DOCUMENT_EXTRACTION_CONTENT_LOG_MAX_CHARS,
              stage: 'docling_chunk_received',
              chunks: parsed.chunks.map((chunk) => ({
                documentId: document.id,
                chunkIndex: chunk.index,
                pages: chunk.pages,
                text: chunk.raw_text,
                embeddingText: chunk.text,
              })),
            });
            context.signal?.throwIfAborted();
            await updateDocumentProcessingStage(document.id, 'CREATE_RETRIEVAL_CHUNKS', 'PERSIST_DOC_CHUNKS', requestId, 30_000);
            context.signal?.throwIfAborted();
            const saved = await this.saveDoclingChunks(document.id, {
              expectedHash: parsed.doc_hash, engine: parsed.engine, tokenizerId: parsed.tokenizer_id,
              chunkerVersion: parsed.chunker_version, pageCount: parsed.page_count,
              chunks: parsed.chunks.map((chunk) => ({
                index: chunk.index, text: chunk.text, rawText: chunk.raw_text,
                headings: chunk.headings, pages: chunk.pages, type: chunk.type,
                tokens: chunk.tokens, provenance: chunk.provenance, formulaEvidence: chunk.formulaEvidence,
                inlineFormulaEvidence: chunk.inlineFormulaEvidence,
              })),
            });
            if (document.tag === 'QUESTIONS'
              && (saved.savedCount !== parsed.chunks.length || saved.chunkIds.length !== parsed.chunks.length || saved.chunkIds.some((id) => !id))) {
              throw new Error(`QUESTIONS_DOC_CHUNKER_PERSISTENCE_INCOMPLETE: esperava persistir ${parsed.chunks.length} chunks e recebeu ${saved.savedCount} IDs=${saved.chunkIds.length}.`);
            }
            logDocumentChunkContent({
              enabled: env.DOCUMENT_EXTRACTION_CONTENT_LOG_ENABLED,
              maxChars: env.DOCUMENT_EXTRACTION_CONTENT_LOG_MAX_CHARS,
              stage: 'docling_chunk_persisted',
              chunks: parsed.chunks.map((chunk, index) => ({
                documentId: document.id,
                chunkId: saved.chunkIds[index] ?? null,
                chunkIndex: chunk.index,
                pages: chunk.pages,
                text: chunk.raw_text,
                embeddingText: chunk.text,
              })),
            });
            if (visualResult) {
              const activeParseRunStore = parseRunStore ?? new PrismaDocumentParseRunStore();
              const idempotencyKey = visualRunKey!;
              const now = new Date().toISOString();
              context.signal?.throwIfAborted();
              await activeParseRunStore.save({
                parseRunId: randomUUID(), documentId: document.id, contentHash,
                parser: 'DOCLING', parserBackend: 'pipeline', parserVersion: visualResult.parserVersion,
                modelVersion: visualResult.tokenizerId, layoutSchemaVersion: 'doc-chunker/v2',
                configurationHash: visualResult.chunkerVersion, idempotencyKey,
                status: 'PROCESSING', createdAt: now, updatedAt: now,
                metrics: { pageCount: visualResult.pageCount, visualAssetPages: visualResult.assets.map((asset) => asset.pageNumber) },
              });
              const parseRun = await activeParseRunStore.findByIdempotencyKey(idempotencyKey);
              if (!parseRun) throw new Error('Não foi possível recuperar o parse run Docling após a criação.');
              visualParseRunId = parseRun.parseRunId;
              try {
                context.signal?.throwIfAborted();
                const persistedVisualAssets = await this.documentVisualAssetRepository!.persistVisualParseRun({
                  documentId: document.id, parseRunId: parseRun.parseRunId,
                  docHash: visualResult.docHash, assets: visualResult.assets,
                });
                if (this.documentVisualIndexingService) {
                  const indexResults = await Promise.allSettled(Object.values(persistedVisualAssets.assetIdsByKey)
                    .map((assetId) => this.documentVisualIndexingService!.describeAndIndexAsset(assetId)));
                  const indexFailures = indexResults.filter((result) => result.status === 'rejected').length;
                  console.log('Indexação das imagens do documento concluída', {
                    event: 'document_visual_assets.indexing_completed', documentId: document.id,
                    parseRunId: parseRun.parseRunId, assetCount: indexResults.length, failureCount: indexFailures,
                  });
                }
                await activeParseRunStore.update(parseRun.parseRunId, {
                  status: visualResult.warnings.length ? 'COMPLETED_WITH_WARNINGS' : 'COMPLETED',
                });
              } catch (error) {
                if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
                await activeParseRunStore.update(parseRun.parseRunId, {
                  status: 'FAILED', errorCode: 'VISUAL_ASSET_PERSIST_FAILED',
                }).catch(() => undefined);
                throw error;
              }
              console.log('Assets visuais privados persistidos', {
                event: 'document_visual_assets.persist_completed', documentId: document.id,
                parseRunId: parseRun.parseRunId, assetCount: visualResult.assets.length,
                warningCount: visualResult.warnings.length,
              });
            }
            if (visualParseRunId && this.documentVisualLinkingService) {
              const linked = await this.documentVisualLinkingService.linkVisualAssetsToChunks(
                visualParseRunId,
                parsed.chunks.flatMap((chunk, index) => {
                  const id = saved.chunkIds[index];
                  return id ? [{ id, text: chunk.text, pages: chunk.pages, provenance: chunk.provenance as Array<Record<string, unknown>> }] : [];
                }),
              );
              console.log('Vínculos de imagens aos chunks calculados', {
                event: 'document_visual_assets.chunk_links_summary', documentId: document.id,
                parseRunId: visualParseRunId, linkedCount: linked.linked.length,
                ambiguousCount: linked.ambiguous.length, missingCount: linked.missing.length,
              });
            }
            return { chunkCount: saved.savedCount, reused: saved.reused };
          }, { engine: 'docling', contentHash, sourceMode: env.DOCUMENT_TEXT_SOURCE });
          doclingChunksPersisted = true;
          console.log('Chunks Docling persistidos', {
            event: 'document_chunks.persist_completed', documentId: document.id,
            chunkCount: result.chunkCount, reused: result.reused,
            engine: 'docling', sourceMode: env.DOCUMENT_TEXT_SOURCE,
          });
        } catch (error) {
          if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
          if (env.DOCUMENT_TEXT_SOURCE !== 'auto' || !isEligibleDocChunkerFallback(error)) throw error;
          console.warn('Doc-chunker falhou; usando PDF.js para esta tentativa', {
            event: 'document_chunker.fallback_started', documentId: document.id,
            errorCode: error instanceof DocChunkerClientError ? error.code : 'DOC_CHUNKER_ERROR',
          });
          doclingFallbackOccurred = true;
        }
      }

      if (doclingChunksPersisted) {
        await this.skipOperations(document.id, ['EXTRACT_TEXT', 'NORMALIZE_TEXT', 'DETECT_BLOCKS'], 'docling_chunks_persisted');
        try {
          await track('GENERATE_CHUNK_EMBEDDINGS', () => this.embeddingService.processDocument(document.id), {
            embeddingModel: 'configured-openrouter-model', source: 'docling',
          });
        } catch (error) {
          if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
          console.warn('Embeddings Docling pendentes; retry continuará pelos chunks persistidos', {
            event: 'document_embeddings.failed', documentId: document.id,
            engine: 'docling', retryable: true,
          });
          throw error;
        }
        if (shouldGenerateTopicProfile(document.tag, document.topicId)) {
          try {
            await this.measureStage(document.id, 'GENERATE_TOPIC_PROFILE',
              () => this.topicProfileGenerationService.processTopic(document.topicId!), context, { profileScope: 'TOPIC' });
          } catch (error) {
            if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
            console.warn('Perfil do tópico não foi gerado; processamento continuará', {
              event: 'monitor.topic_profile_generation_failed_non_blocking', documentId: document.id, error,
            });
          }
        }
        if (document.tag === 'QUESTIONS') {
          try {
            await track(
              'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
              () => this.questionExtractionService.processDocument(document.id),
              { documentTag: document.tag, source: 'docling_chunks_with_embeddings' },
            );
          } catch (error) {
            if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
            nonBlockingFailures.push({ operation: 'EXTRACT_QUESTIONS_TO_PENDING_REVIEW', error });
            console.warn('Extração estruturada de QUESTIONS pendente para revisão/retry', {
              event: 'monitor.question_extraction_failed_non_blocking', documentId: document.id, error,
            });
          }
          await this.skipOperations(document.id, ['MATCH_ANSWER_KEYS', 'GENERATE_FLASHCARD_CANDIDATES'], 'question_extraction_integrated');
        } else {
          await this.skipOperations(document.id, [
            'EXTRACT_QUESTIONS_TO_PENDING_REVIEW', 'MATCH_ANSWER_KEYS', 'GENERATE_FLASHCARD_CANDIDATES',
          ], 'document_tag_knowledge_base');
        }
      }

      if (this.documentIngestionV3Service && env.DOCUMENT_TEXT_SOURCE === 'pdfjs' && shouldProcessDocumentContent(document.tag)) {
        try {
          console.log('Enviando PDF ao Docling para extracao de layout', {
            event: 'monitor.document_ingestion_v3_started',
            documentId: document.id,
            parser: 'DOCLING',
            sizeBytes: pdfBytes.byteLength,
          });
          const v3Result = await this.measureStage(
            document.id,
            'PARSE_DOCLING',
            () => this.documentIngestionV3Service!.processDocument({
              documentId: document.id,
              storagePath: document.storagePath,
              originalName: document.originalName,
              mimeType: document.mimeType,
              sizeBytes: document.sizeBytes,
              contentHash,
              fileBytes: pdfBytes,
              backend: 'pipeline',
              parserVersion: 'docling-v3',
              modelVersion: 'docling-layout-v3',
              configurationHash: `worker:${DOCUMENT_PROCESSING_VERSION}`,
              schemaVersion: 'layout-v1',
            }),
            context,
            { parser: 'DOCLING', sizeBytes: pdfBytes.byteLength },
          );
          console.log('Shadow parser V3 executado', {
            event: 'monitor.document_ingestion_v3_shadow_completed',
            documentId: document.id,
            parseRunId: v3Result.parseRunId,
            status: v3Result.status,
            layoutPersisted: v3Result.layoutPersisted,
            fallbackReason: v3Result.fallbackReason ?? null,
          });
          if (v3Result.status === 'FALLBACK_REQUIRED') {
            throw new Error(v3Result.fallbackReason ?? 'Docling solicitou fallback.');
          }
        } catch (error) {
          if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
          const errorMessage = error instanceof Error ? error.message : String(error);
          context.signal?.throwIfAborted();
          await markDocumentFailed(document.id, `Docling falhou; extração legada desativada: ${errorMessage}`);
          console.log('Docling falhou; processamento interrompido sem fallback legado', {
            event: 'monitor.document_ingestion_v3_failed_processing_paused',
            documentId: document.id,
            errorMessage,
            error,
          });
          throw error;
        }
      }

      if (shouldProcessDocumentContent(document.tag) && !doclingChunksPersisted) {
        console.log('Iniciando extracao de texto da base de conhecimento', {
          event: 'monitor.document_text_extraction_started',
          documentId: document.id,
        });

        const parsedPdf = await track(
          'EXTRACT_TEXT',
          async () => {
            const pages = await extractPdfPagesWithLayout(pdfBytes);
            return {
              total: pages.length,
              pages: pages.map((page) => ({
                num: page.num,
                text: page.text,
                hasImages: page.hasImages,
                imageCount: page.imageCount,
              })),
              text: pages.map((page) => page.text).join('\n\n'),
            };
          },
          { mimeType: document.mimeType, sizeBytes: document.sizeBytes },
        );

        // Docling is the source of truth when it has persisted text. Build
        // pages from every textual layout element so OCR and native parser
        // content both reach downstream normalization and question extraction.
        const latestDoclingRun = await prisma.documentParseRun.findFirst({
          where: { documentId: document.id, parserName: 'DOCLING', status: { in: ['COMPLETED', 'COMPLETED_WITH_WARNINGS'] } },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
        if (latestDoclingRun) {
          const elements = await prisma.documentLayoutElement.findMany({
            where: { documentId: document.id, parseRunId: latestDoclingRun.id },
            orderBy: [{ pageNumber: 'asc' }, { readingOrder: 'asc' }],
            select: { pageNumber: true, category: true, rawText: true, normalizedText: true, latex: true, html: true },
          });
          const pageMap = new Map<number, string[]>();
          for (const element of elements) {
            const content = (element.normalizedText || element.rawText || element.latex || element.html || '').trim();
            if (!content) continue;
            const page = pageMap.get(element.pageNumber) ?? [];
            page.push(content);
            pageMap.set(element.pageNumber, page);
          }
          const doclingPages = [...pageMap.entries()].map(([num, parts]) => ({
            num, text: parts.join('\n'), hasImages: false, imageCount: 0,
          }));
          const doclingText = doclingPages.map((page) => page.text).join('\n\n');
          if (doclingText.trim().length > 0) {
            console.log('Usando texto integral do OCR Docling na extração documental', {
              event: 'monitor.document_ocr_text_selected', documentId: document.id,
              parseRunId: latestDoclingRun.id, pageCount: doclingPages.length,
              textChars: doclingText.length, pdfjsTextChars: parsedPdf.text.length,
              elementCount: elements.length,
            });
            parsedPdf.text = doclingText;
            parsedPdf.pages = doclingPages;
            parsedPdf.total = Math.max(parsedPdf.total, doclingPages.length);
          }
        }

        console.log('Texto extraido do documento', {
          event: 'monitor.document_text_extraction_completed',
          documentId: document.id,
          textChars: parsedPdf.text.length,
          pageCount: parsedPdf.total,
          parsedPageCount: parsedPdf.pages.length,
        });

        const textExtraction = await track(
          'NORMALIZE_TEXT',
          () => this.documentTextExtractionService.process(document.id, parsedPdf, document.sizeBytes),
          { extractionVersion: 'pdf-layout-v2-column-aware' },
        );

        context.signal?.throwIfAborted();
        await completeDocumentProcessingJob(document.id, 'EXTRACT_TEXT', {
          textChars: parsedPdf.text.length,
          pageCount: parsedPdf.total,
        });

        if (textExtraction.quality === 'FAILED') {
          throw new Error('Nao foi possivel extrair texto do PDF.');
        }

        if (textExtraction.quality === 'NEEDS_OCR') {
          context.signal?.throwIfAborted();
          await markDocumentNeedsOcr(document.id);
          await this.skipOperations(document.id, [
            'DETECT_BLOCKS',
            'CREATE_RETRIEVAL_CHUNKS',
            'GENERATE_CHUNK_EMBEDDINGS',
            'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
            'MATCH_ANSWER_KEYS',
            'GENERATE_FLASHCARD_CANDIDATES',
            'READY_FOR_REVIEW',
          ], 'document_requires_ocr');
          console.log('Processamento interrompido: documento precisa de OCR', {
            event: 'monitor.document_processing_needs_ocr',
            documentId: document.id,
            documentTextId: textExtraction.documentTextId,
          });
          return;
        }

        const blockResult = await track(
          'DETECT_BLOCKS',
          () => this.documentBlockDetectionService.process(document.id, textExtraction.documentTextId),
          { documentTextId: textExtraction.documentTextId },
        );
        console.log('Blocos estruturais prontos antes do chunking', {
          event: 'monitor.document_blocks_ready_for_chunking',
          documentId: document.id,
          documentTextId: textExtraction.documentTextId,
          blockCount: blockResult.blockCount,
          typeCounts: blockResult.typeCounts,
        });

        const legacyChunkResult = await track(
          'CREATE_RETRIEVAL_CHUNKS',
          async () => {
            if (document.tag !== 'QUESTIONS') return this.chunkService.processDocument(document.id, textExtraction.documentTextId);
            const normalizer = new TextNormalizationService();
            const normalizedPages = parsedPdf.pages.map((page) => ({ num: page.num, text: normalizer.normalize(page.text).normalizedContent }));
            const result = buildFullDocumentTextChunks(normalizedPages);
            if (!result.chunks.length) throw new Error('Documento QUESTIONS não gerou chunks de texto.');
            if (result.uncoveredPages.length) {
              throw new Error(`Cobertura de texto incompleta: páginas sem texto reconhecido: ${result.uncoveredPages.join(', ')}.`);
            }
            context.signal?.throwIfAborted();
            const saved = await this.saveDoclingChunks(document.id, {
              expectedHash: contentHash, engine: 'pdfjs-full-text', tokenizerId: 'gpt-tokenizer-cl100k',
              chunkerVersion: 'questions-full-page-text-v1', pageCount: parsedPdf.total, chunks: result.chunks,
            });
            if (visualParseRunId && this.documentVisualLinkingService) {
              const linked = await this.documentVisualLinkingService.linkVisualAssetsToChunks(visualParseRunId, result.chunks.flatMap((chunk, index) => {
                const id = saved.chunkIds[index];
                return id ? [{ id, text: chunk.text, pages: chunk.pages, provenance: chunk.provenance.map((entry) => ({
                  ...(typeof entry.page === 'number' ? { page: entry.page } : {}),
                  ...(typeof entry.item_ref === 'string' ? { item_ref: entry.item_ref } : {}),
                  ...(typeof entry.reading_order === 'number' ? { reading_order: entry.reading_order } : {}),
                  ...(Array.isArray(entry.bbox) && entry.bbox.every((value) => typeof value === 'number') ? { bbox: entry.bbox as number[] } : {}),
                })) }] : [];
              }));
              console.log('Imagens por página vinculadas aos chunks de texto integral de QUESTIONS', {
                event: 'document_visual_assets.question_full_text_chunk_links_completed', documentId: document.id,
                parseRunId: visualParseRunId, linkedCount: linked.linked.length,
                reviewCandidateCount: linked.ambiguous.reduce((sum, item) => sum + item.candidateAssetIds.length, 0),
              });
            }
            console.log('Chunks QUESTIONS cobrem o texto normalizado de todas as páginas', {
              event: 'monitor.questions_full_text_chunks_persisted', documentId: document.id,
              chunksCount: saved.savedCount, pages: Object.keys(result.coveredCharsByPage).length,
              coveredChars: Object.values(result.coveredCharsByPage).reduce((sum, value) => sum + value, 0),
              reused: saved.reused,
            });
            return { chunkCount: saved.savedCount, reused: saved.reused };
          },
          { documentTextId: textExtraction.documentTextId, chunkingMode: document.tag === 'QUESTIONS' ? 'FULL_PAGE_TEXT' : 'SEMANTIC_BLOCKS' },
        );
        if (doclingFallbackOccurred) {
          console.log('Fallback PDF.js concluído', {
            event: 'document_chunker.fallback_completed', documentId: document.id,
            effectiveEngine: 'pdfjs', chunkCount: Number((legacyChunkResult as { chunkCount?: number })?.chunkCount ?? 0),
          });
        }

        let embeddingResult = { chunkCount: 0, batchCount: 0 };
        let embeddingsSucceeded = false;
        try {
          embeddingResult = await track(
            'GENERATE_CHUNK_EMBEDDINGS',
            () => this.embeddingService.processDocument(document.id),
            { embeddingModel: 'configured-openrouter-model' },
          );
          embeddingsSucceeded = embeddingResult.chunkCount > 0;
          console.log('Chunks da base de conhecimento vetorizados', {
            event: 'monitor.document_embeddings_saved',
            documentId: document.id,
            chunkCount: embeddingResult.chunkCount,
            batchCount: embeddingResult.batchCount,
            embeddingStatus: 'READY',
          });
        } catch (error) {
          if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
          nonBlockingFailures.push({ operation: 'GENERATE_CHUNK_EMBEDDINGS', error });
          console.log('Embeddings indisponiveis; processamento textual e questoes continuarao', {
            event: 'monitor.document_embeddings_failed_non_blocking',
            documentId: document.id,
            error,
          });
          if (document.tag === 'QUESTIONS') {
            throw new Error('A extração de QUESTIONS foi interrompida porque os embeddings não foram persistidos.', { cause: error });
          }
        }

        if (shouldGenerateTopicProfile(document.tag, document.topicId)) {
          try {
            await this.measureStage(
              document.id,
              'GENERATE_TOPIC_PROFILE',
              () => this.topicProfileGenerationService.processTopic(document.topicId!),
              context,
              { profileScope: 'TOPIC' },
            );
          } catch (error) {
            if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
            console.log('Perfil do topico nao foi gerado; processamento continuara', {
              event: 'monitor.topic_profile_generation_failed_non_blocking',
              documentId: document.id,
              topicId: document.topicId,
              subjectId: document.subjectId,
              error,
            });
          }
        }

        if (shouldExtractQuestionsForDocument(document.tag)) {
          try {
            const questionResult = await track(
              'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
              () => this.questionExtractionService.processDocument(document.id),
              { documentTag: document.tag },
            );
            const flashcardResult = await track(
              'MATCH_ANSWER_KEYS',
              async () => undefined,
              { integratedInto: 'EXTRACT_QUESTIONS_TO_PENDING_REVIEW', questionResult: 'completed' },
            );
          } catch (error) {
            if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
            nonBlockingFailures.push({ operation: 'EXTRACT_QUESTIONS_TO_PENDING_REVIEW', error });
            await skipDocumentProcessingJob(
              document.id,
              'MATCH_ANSWER_KEYS',
              { reason: 'question_extraction_failed_non_blocking' },
            );
            console.log('Agente de questoes falhou, documento continua pronto', {
              event: 'monitor.question_extraction_failed_non_blocking',
              documentId: document.id,
              error,
            });
          }
        } else if (document.tag === 'KNOWLEDGE_BASE') {
          await this.skipOperations(document.id, [
            'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
            'MATCH_ANSWER_KEYS',
          ], 'document_tag_knowledge_base');
        }

        if (document.tag === 'FLASHCARDS') {
          if (shouldGenerateFlashcardsAfterEmbeddings(document.tag, embeddingsSucceeded, embeddingResult.chunkCount)) {
            const flashcardResult = await track(
              'GENERATE_FLASHCARD_CANDIDATES',
              () => this.flashcardGenerationService.processDocument(document.id, this.flashcardConcurrency),
              { documentTag: document.tag, concurrency: this.flashcardConcurrency, embeddingChunkCount: embeddingResult.chunkCount },
            );
            if (flashcardResult.status !== 'READY') nonBlockingFailures.push({ operation: 'GENERATE_FLASHCARD_CANDIDATES', error: new Error(flashcardResult.status) });
            const emptyWarning = flashcardsEmptyWarning(flashcardResult);
            if (emptyWarning) processingWarnings.push(emptyWarning);
          } else {
            await skipDocumentProcessingJob(document.id, 'GENERATE_FLASHCARD_CANDIDATES', {
              reason: 'embeddings_failed_this_execution',
            });
          }
        } else {
          await skipDocumentProcessingJob(document.id, 'GENERATE_FLASHCARD_CANDIDATES', {
            reason: 'automatic_flashcard_generation_disabled',
          });
        }

        if (document.tag === 'FLASHCARDS') {
          await this.skipOperations(document.id, [
            'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
            'MATCH_ANSWER_KEYS',
          ], 'document_tag_flashcards');
        }

      }

      if (!shouldProcessDocumentContent(document.tag)) {
        await this.skipOperations(document.id, [
          'EXTRACT_TEXT',
          'NORMALIZE_TEXT',
          'DETECT_BLOCKS',
          'CREATE_RETRIEVAL_CHUNKS',
          'GENERATE_CHUNK_EMBEDDINGS',
          'EXTRACT_QUESTIONS_TO_PENDING_REVIEW',
          'MATCH_ANSWER_KEYS',
          'GENERATE_FLASHCARD_CANDIDATES',
        ], `document_tag_${document.tag.toLowerCase()}_not_supported_yet`);
      }

      const documentStatus = resolveDocumentStatus(nonBlockingFailures, processingWarnings);
      if (documentStatus === 'PARTIAL_SUCCESS') {
        const failedOperations = nonBlockingFailures.map(({ operation }) => operation);
        context.signal?.throwIfAborted();
        await markDocumentPartialSuccess(
          document.id,
          [`Operacoes pendentes: ${failedOperations.join(', ')}`, `Avisos: ${processingWarnings.join(', ')}`].filter(Boolean).join('; '),
        );
      } else {
        context.signal?.throwIfAborted();
        await markDocumentReady(document.id);
      }
      await track(
        'READY_FOR_REVIEW',
        async () => undefined,
        { documentStatus },
      );

      console.log('Documento processado pelo worker', {
        event: 'monitor.document_worker_completed',
        documentId: document.id,
        mimeType: document.mimeType,
        expectedBytes: document.sizeBytes,
        downloadedBytes: data.size,
        durationMs: Date.now() - startedAt,
        status: documentStatus,
      });
      await appendProcessingTimeReport([
        `## Documento: ${document.originalName}`,
        `- Documento ID: \`${document.id}\``,
        `- Status: ${documentStatus}`,
        `- Iniciado em: ${new Date(startedAt).toISOString()}`,
        `- Finalizado em: ${new Date().toISOString()}`,
        `- Tempo total: ${formatDuration(Date.now() - startedAt)}`,
        `- Falhas nao bloqueantes: ${nonBlockingFailures.length}`,
      ].join('\n'));
    } catch (error) {
      if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
      context.signal?.throwIfAborted();
      await markDocumentFailed(
        document.id,
        error instanceof Error ? error.message : String(error),
      );
      console.log('Erro no processamento do documento pelo worker', {
        event: 'monitor.document_processing_failed',
        documentId: document.id,
        durationMs: Date.now() - startedAt,
        error,
      });
      await appendProcessingTimeReport([
        `## Documento: ${document.originalName}`,
        `- Documento ID: \`${document.id}\``,
        '- Status: FAILED',
        `- Iniciado em: ${new Date(startedAt).toISOString()}`,
        `- Finalizado em: ${new Date().toISOString()}`,
        `- Tempo total: ${formatDuration(Date.now() - startedAt)}`,
        `- Erro: ${error instanceof Error ? error.message : String(error)}`,
      ].join('\n'));
      throw error;
    }
  }

  private async processVisualAssetsOnly(
    document: { id: string; originalName: string; mimeType: string },
    fileBytes: Uint8Array,
    contentHash: string,
  ) {
    if (!this.docChunkerV2Client || !this.documentVisualAssetRepository) {
      throw new Error('Cliente v2 ou persistência de assets visuais não configurados.');
    }
    const idempotencyKey = buildDoclingCacheIdentity(document.id, contentHash).idempotencyKey;
    const store = new PrismaDocumentParseRunStore();
    const existing = await store.findByIdempotencyKey(idempotencyKey);
    if (existing?.status === 'COMPLETED' || existing?.status === 'COMPLETED_WITH_WARNINGS') {
      return { parseRunId: existing.parseRunId, assetCount: 0, warningCount: 0, reused: true };
    }

    const requestId = stableParserRequestId(document.id, 'VISUAL_ASSETS', contentHash);
    const visual = await this.docChunkerV2Client.chunkWithAssets({
      documentId: document.id, expectedSha256: contentHash, fileName: document.originalName,
      mimeType: document.mimeType, fileBytes, requestId,
    });
    const now = new Date().toISOString();
    await store.save({
      parseRunId: existing?.parseRunId ?? randomUUID(), documentId: document.id, contentHash,
      parser: 'DOCLING', parserBackend: 'pipeline', parserVersion: visual.parserVersion,
      modelVersion: visual.tokenizerId, layoutSchemaVersion: 'doc-chunker/v2',
      configurationHash: visual.chunkerVersion, idempotencyKey, status: 'PROCESSING',
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    });
    const parseRun = await store.findByIdempotencyKey(idempotencyKey);
    if (!parseRun) throw new Error('Não foi possível recuperar o parse run após o processamento visual.');
    try {
      await this.documentVisualAssetRepository.persistVisualParseRun({
        documentId: document.id, parseRunId: parseRun.parseRunId,
        docHash: visual.docHash, assets: visual.assets,
      });
      await store.update(parseRun.parseRunId, { status: visual.warnings.length ? 'COMPLETED_WITH_WARNINGS' : 'COMPLETED' });
    } catch (error) {
      await store.update(parseRun.parseRunId, { status: 'FAILED', errorCode: 'VISUAL_ASSET_PERSIST_FAILED' }).catch(() => undefined);
      throw error;
    }
    return { parseRunId: parseRun.parseRunId, assetCount: visual.assets.length, warningCount: visual.warnings.length, reused: false };
  }

  private async requireDocumentTeacher(document: { id: string; monitorId: string }) {
    const tenant = await prisma.monitorDocument.findFirst({ where: { id: document.id, monitorId: document.monitorId }, select: { teacherId: true } });
    if (!tenant) throw new Error('Documento não pertence ao monitor esperado para o processamento da base.');
    return tenant.teacherId;
  }

  /**
   * Livro grande (original no bucket de originais): inspeção leve, plano de lotes pelo peso das páginas
   * e processamento em fatias curtas. Cada fatia devolve a tarefa e reenfileira uma continuação idempotente.
   */
  private async processLargeKnowledgeDocument(document: Omit<ProcessingDocument, 'originalObject'> & { originalObject: LargeKnowledgeOriginal | null }, context: DocumentWorkerContext, startedAt: number) {
    let original: LargeKnowledgeOriginal = document.originalObject!;
    if (document.tag !== 'KNOWLEDGE_BASE') throw new PermanentTaskError(LARGE_BOOK_NOT_KNOWLEDGE_BASE_MESSAGE, 'large_book_not_knowledge_base');
    if (!this.originalRefEnabled || !this.knowledgeBatchProcessingEnabled || !this.knowledgeInspector) {
      throw new PermanentTaskError(LARGE_BOOK_DISABLED_MESSAGE, 'large_book_disabled');
    }
    if (original.provider === 'gcs' && (!original.sha256 || !original.objectKey.toLowerCase().endsWith('.pdf'))) {
      const teacherId = await this.requireDocumentTeacher(document);
      original = await this.measureStage(document.id, 'CONVERT_TO_PDF', () => this.pdfPreparation.convertOriginal(document, original, teacherId), context) ?? original;
    }
    if (original.provider !== 'gcs' || !original.sha256 || original.generation === null || original.generation === undefined) {
      throw new PermanentTaskError('O original do livro não está completo para processamento. Reenvie o arquivo.', 'large_book_original_incomplete');
    }
    const source: KnowledgeSourceRef = {
      version: 'document-original-ref/v1', provider: 'gcs', bucket: original.bucket, objectKey: original.objectKey,
      generation: original.generation.toString(), sizeBytes: Number(original.sizeBytes), sha256: original.sha256.toLowerCase(),
    };
    const tenant = { teacherId: await this.requireDocumentTeacher(document) };
    const { restartKey, waits } = parseDocumentJobId(document.id, context.jobId);

    context.signal?.throwIfAborted();
    const inspection = await this.measureStage(document.id, 'COUNT_PDF_PAGES', () => this.knowledgeInspector!.inspect({
      documentId: document.id,
      requestId: stableCloudRunJobRequestId('inspect', document.id, source.sha256, source.generation),
      source, signal: context.signal,
    }), context, { contentHash: source.sha256, large: true }).catch((error: unknown) => {
      if (CAPACITY_CODES.has(String((error as { code?: unknown } | null)?.code)) && waits < MAX_INSPECTION_WAITS && this.enqueueContinuation && !context.signal?.aborted) return null;
      throw error;
    });
    if (!inspection) {
      // Nuvem sem vaga: espera em nova tarefa, sem gastar as tentativas do material.
      const generation = `${restartKey ? `reprocess-${restartKey.slice(restartKey.lastIndexOf('-') + 1)}` : `inspecao-${source.sha256.slice(0, 12)}-${Math.floor(startedAt / 1000)}`}-espera-${waits + 1}`;
      await this.enqueueContinuation!(document.id, generation, env.KNOWLEDGE_LARGE_THROTTLE_DELAY_SECONDS);
      console.log('Contagem de páginas aguardando vaga', { event: 'monitor.inspection_waiting_capacity', documentId: document.id, waits: waits + 1 });
      return;
    }
    if (inspection.contentHash !== source.sha256 || inspection.pageCount < 1) throw new Error('A inspeção do livro não confirmou o original esperado.');
    const pageCount = inspection.pageCount;
    const batchPlan = planKnowledgeBatches(inspection.pages, {
      maxPages: env.KNOWLEDGE_BATCH_SIZE,
      scannedPagesPerBatch: env.KNOWLEDGE_LARGE_SCANNED_PAGES_PER_BATCH,
    });
    const profile = buildKnowledgeProfile(env.KNOWLEDGE_BATCH_SIZE);
    const configurationHash = hashKnowledgeProfile(profile);
    const batchProcessor = this.knowledgeBatchProcessingService ?? createKnowledgeBatchProcessingService({
      fetchImpl: this.parserFetch,
      requestIdFactory: this.cloudRunJobFetch ? (input) => stableCloudRunJobRequestId('batch', input.documentId, input.runId, input.pageStart.toString(), input.pageEnd.toString(), input.configurationHash) : undefined,
    });
    const materializer = this.knowledgeGenerationMaterializer ?? new KnowledgeGenerationMaterializerService();

    const outcome = await this.runTrackedOperation(document.id, 'CREATE_RETRIEVAL_CHUNKS', async (): Promise<KnowledgeWorkerOutcome> => {
      context.signal?.throwIfAborted();
      const processing = await batchProcessor.process({
        documentId: document.id,
        teacherId: tenant.teacherId,
        monitorId: document.monitorId,
        contentHash: source.sha256,
        configurationHash,
        parserVersion: KNOWLEDGE_PARSER_VERSION,
        profile,
        pageCount,
        // Livro grande: orçamento cresce com as páginas (30 s/página), nunca abaixo do padrão.
        pageBudgetSeconds: Math.max(env.KNOWLEDGE_DOCUMENT_BUDGET_SECONDS, pageCount * 30),
        batchPlan,
        source,
        slice: {
          maxBatches: env.KNOWLEDGE_LARGE_MAX_BATCHES_PER_SLICE,
          // Lote que não caberia na entrega fica para a próxima fatia.
          maxMs: largeSliceMaxMs({
            configuredMs: env.KNOWLEDGE_LARGE_SLICE_MAX_MS, elapsedMs: Date.now() - startedAt,
            batchTimeoutMs: Math.max(env.KNOWLEDGE_BATCH_REQUEST_TIMEOUT_MS, env.KNOWLEDGE_BATCH_TIMEOUT_MS + 30_000),
          }),
          globalLimit: env.KNOWLEDGE_LARGE_GLOBAL_CONCURRENCY,
          parallelBatches: env.KNOWLEDGE_DOCUMENT_PARALLEL_BATCHES,
        },
        owner: `${context.jobId ?? document.id}:${context.attempt ?? 1}:${randomUUID()}`,
        signal: context.signal,
        ...(restartKey ? { explicitRestartKey: restartKey } : {}),
      });
      return this.resolveKnowledgeOutcome(processing, document, tenant.teacherId, materializer, context.finalAttempt);
    }, { contentHash: source.sha256, configurationHash, parserVersion: KNOWLEDGE_PARSER_VERSION, pageCount, batches: batchPlan.length, large: true }, context);

    const progress = outcome.progressStatus;
    if (outcome.status === 'READY') {
      await this.publishKnowledgeReady(document, outcome, pageCount, context, startedAt);
      return;
    }
    if (progress === 'CONTINUE' || progress === 'THROTTLED' || progress === 'QUEUED') {
      if (!this.enqueueContinuation) throw new Error('Continuação de livro grande sem fila configurada.');
      const throttled = progress === 'THROTTLED';
      const delaySeconds = throttled || progress === 'QUEUED' ? env.KNOWLEDGE_LARGE_THROTTLE_DELAY_SECONDS : 5;
      const generation = largeBookContinuationKey({ ...outcome, status: progress }, Date.now(), env.KNOWLEDGE_LARGE_THROTTLE_DELAY_SECONDS);
      context.signal?.throwIfAborted();
      await this.enqueueContinuation(document.id, generation, delaySeconds);
      console.log('Livro grande: fatia concluída, continuação enfileirada', {
        event: 'monitor.large_book_slice', documentId: document.id, runId: outcome.runId, status: progress,
        completedPages: outcome.completedPages, totalPages: outcome.totalPages,
        completedBatches: outcome.completedBatches, totalBatches: outcome.totalBatches, delaySeconds,
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    if (progress === 'LOCKED') {
      // Outro executor tem o lease da execução e segue com ela; se ele cair, a fila desta tarefa tenta de novo.
      console.log('Livro grande: execução em andamento por outro executor', {
        event: 'monitor.large_book_locked', documentId: document.id, runId: outcome.runId,
      });
      return;
    }
    if (outcome.status === 'FAILED') {
      throw new PermanentTaskError(outcome.errorMessage ?? 'Não foi possível processar o livro. Reenvie o arquivo.', 'large_book_failed');
    }
    if (progress === 'PAUSED_TIMEOUT') {
      throw new PermanentTaskError(`Não foi possível processar o livro dentro do tempo limite (${outcome.completedPages} de ${outcome.totalPages} páginas prontas). As páginas já processadas foram preservadas; tente reprocessar mais tarde.`, 'large_book_budget');
    }
    throw new Error(`KNOWLEDGE_BATCH_PROCESSING_${progress ?? outcome.status}: run=${outcome.runId}, páginas=${outcome.completedPages}/${outcome.totalPages}, lotes=${outcome.completedBatches}/${outcome.totalBatches}.`);
  }

  private async resolveKnowledgeOutcome(
    processing: KnowledgeBatchProcessingResult,
    document: { id: string; monitorId: string },
    teacherId: string,
    materializer: Pick<KnowledgeGenerationMaterializerService, 'materializeAndPublish'>,
    finalAttempt = false,
  ): Promise<KnowledgeWorkerOutcome> {
    if (processing.status === 'COMPLETED') {
      const activeGeneration = await prisma.knowledgeDocumentGeneration.findUnique({
        where: { runId: processing.runId },
        select: { id: true, status: true },
      });
      if (activeGeneration?.status !== 'ACTIVE') throw new Error('Execução marcada como concluída sem geração ativa confirmada.');
      const [chunkCount, assetCount, pagesWithoutText] = await Promise.all([
        prisma.documentChunk.count({ where: { generationId: activeGeneration.id } }),
        prisma.documentVisualAsset.count({ where: { generationId: activeGeneration.id } }),
        findPagesWithoutText(processing.runId),
      ]);
      return { ...processing, status: 'READY', generationId: activeGeneration.id, chunkCount, assetCount, pagesWithoutText };
    }
    if (processing.status !== 'READY_TO_PUBLISH') {
      return {
        ...processing,
        progressStatus: processing.status,
        status: processing.status === 'FAILED' ? 'FAILED' as const : 'PARTIAL_SUCCESS' as const,
      };
    }

    const published = await materializer.materializeAndPublish({
      documentId: document.id,
      teacherId,
      monitorId: document.monitorId,
      runId: processing.runId,
    }, { finalAttempt });
    if (published.status !== 'COMPLETED') throw new Error('Materializador não confirmou a publicação da geração completa.');
    return { ...processing, ...published, status: 'READY', runId: processing.runId, pagesWithoutText: await findPagesWithoutText(processing.runId) };
  }

  /** Etapas finais comuns (caminho antigo e livro grande): pula operações, conclui embeddings e marca READY. */
  private async publishKnowledgeReady(
    document: ProcessingDocument,
    outcome: KnowledgeWorkerOutcome,
    pageCount: number,
    context: DocumentWorkerContext,
    startedAt: number,
  ) {
    const track = <T>(operation: DocumentProcessingOperation, action: () => Promise<T>, inputSnapshot?: Prisma.InputJsonValue) =>
      this.runTrackedOperation(document.id, operation, action, inputSnapshot, context);
    await this.skipOperations(document.id, ['EXTRACT_TEXT', 'NORMALIZE_TEXT', 'DETECT_BLOCKS'], 'knowledge_generation_published');
    context.signal?.throwIfAborted();
    await completeDocumentProcessingJob(document.id, 'GENERATE_CHUNK_EMBEDDINGS', {
      status: 'READY', source: 'knowledge_generation', runId: outcome.runId,
      generationId: outcome.generationId ?? null,
      completedPages: outcome.completedPages, totalPages: outcome.totalPages,
      chunkCount: outcome.chunkCount ?? null,
      assetCount: outcome.assetCount ?? null,
    });
    await this.skipOperations(document.id, [
      'EXTRACT_QUESTIONS_TO_PENDING_REVIEW', 'MATCH_ANSWER_KEYS', 'GENERATE_FLASHCARD_CANDIDATES',
    ], 'document_tag_knowledge_base');
    if (document.tag !== 'VIDEO_TRANSCRIPT' && shouldGenerateTopicProfile(document.tag, document.topicId)) {
      try {
        await this.measureStage(document.id, 'GENERATE_TOPIC_PROFILE',
          () => this.topicProfileGenerationService.processTopic(document.topicId!), context, { profileScope: 'TOPIC' });
      } catch (error) {
        if (context.signal?.aborted || error instanceof FenceLostError) throw error; // sem lease/token: não grava estado de falha
        console.warn('Perfil do tópico não foi gerado; processamento continuará', {
          event: 'monitor.topic_profile_generation_failed_non_blocking', documentId: document.id, error,
        });
      }
    }
    context.signal?.throwIfAborted();
    const pagesWithoutText = outcome.pagesWithoutText ?? [];
    const documentStatus = pagesWithoutText.length ? 'PARTIAL_SUCCESS' : 'READY';
    if (pagesWithoutText.length) await markDocumentPartialSuccess(document.id, pagesWithoutTextWarning(pagesWithoutText));
    else await markDocumentReady(document.id);
    await track('READY_FOR_REVIEW', async () => undefined, {
      documentStatus, knowledgeRunId: outcome.runId,
      generationId: outcome.generationId ?? null,
    });
    console.log('Base de conhecimento processada e geração publicada', {
      event: 'monitor.knowledge_generation_published', documentId: document.id,
      runId: outcome.runId, generationId: outcome.generationId ?? null,
      status: documentStatus, pagesWithoutText: pagesWithoutText.length,
      pageCount, chunkCount: outcome.chunkCount ?? null,
      assetCount: outcome.assetCount ?? null,
      durationMs: Date.now() - startedAt,
    });
  }

  private async skipOperations(
    documentId: string,
    operations: DocumentProcessingOperation[],
    reason: string,
  ) {
    for (const operation of operations) {
      await skipDocumentProcessingJob(documentId, operation, { reason });
    }
  }

  private async runTrackedOperation<T>(
    documentId: string,
    operation: DocumentProcessingOperation,
    action: () => Promise<T>,
    inputSnapshot?: Prisma.InputJsonValue,
    context: DocumentWorkerContext = {},
  ) {
    const startedAt = Date.now();
    const monotonicStartedAt = performance.now();
    await startDocumentProcessingJob(documentId, operation, inputSnapshot);
    const requestId = randomUUID();
    await updateDocumentProcessingStage(
      documentId, operation, operation, requestId, env.DOCUMENT_CHUNKER_REQUEST_TIMEOUT_MS,
    );
    console.log('Etapa do documento iniciada', {
      event: 'document_processing_stage.started', timestamp: new Date().toISOString(), service: 'worker',
      request_id: requestId, document_id: documentId, job_id: context.jobId ?? null,
      job_attempt: context.attempt ?? null, stage: operation,
    });
    try {
      const result = await action();
      const outputSummary = sanitizeFlashcardOutputSummary(result);
      const finishedAt = Date.now();
      outputSummary.durationMs = Math.round(performance.now() - monotonicStartedAt);
      const operationStatus = resolveTrackedOperationStatus(result);
      if (operationStatus === 'FAILED' || operationStatus === 'PARTIAL_SUCCESS') {
        outputSummary.status = operationStatus;
        if (operationStatus === 'FAILED') {
          await failDocumentProcessingJob(documentId, operation, new Error('Falha total na geracao de flashcards.'), outputSummary);
          await appendProcessingStageReport({
            documentId,
            stage: operation,
            status: 'FAILED',
            startedAt: new Date(startedAt).toISOString(),
            finishedAt: new Date(finishedAt).toISOString(),
            durationMs: finishedAt - startedAt,
            attempt: context.attempt,
            jobId: context.jobId,
            details: stageDetails(outputSummary),
            error: 'Falha total na geracao de flashcards.',
          });
          return result;
        }
      }
      await completeDocumentProcessingJob(documentId, operation, {
        ...outputSummary,
      }, operationStatus === 'PARTIAL_SUCCESS' ? 'PARTIAL_SUCCESS' : 'READY');
      console.log('Etapa do documento concluída', {
        event: 'document_processing_stage.completed', timestamp: new Date().toISOString(), service: 'worker',
        request_id: requestId, document_id: documentId, job_id: context.jobId ?? null,
        job_attempt: context.attempt ?? null, stage: operation,
        outcome: operationStatus === 'PARTIAL_SUCCESS' ? 'partial_success' : 'completed',
        duration_ms: outputSummary.durationMs, ...stageDetails(outputSummary),
      });
      await appendProcessingStageReport({
        documentId,
        stage: operation,
        status: operationStatus === 'PARTIAL_SUCCESS' ? 'PARTIAL_SUCCESS' : 'READY',
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(finishedAt).toISOString(),
        durationMs: outputSummary.durationMs as number,
        attempt: context.attempt,
        jobId: context.jobId,
        details: stageDetails(outputSummary),
      });
      return result;
    } catch (error) {
      await failDocumentProcessingJob(documentId, operation, error);
      const finishedAt = Date.now();
      console.error('Etapa do documento falhou', {
        event: 'document_processing_stage.failed', timestamp: new Date().toISOString(), service: 'worker',
        request_id: requestId, document_id: documentId, job_id: context.jobId ?? null,
        job_attempt: context.attempt ?? null, stage: operation, outcome: 'failed',
        duration_ms: Math.round(performance.now() - monotonicStartedAt), error_code: error instanceof DocChunkerClientError ? error.code : 'DOCUMENT_PROCESSING_FAILED',
        error_class: error instanceof Error ? error.name : 'UnknownError',
      });
      console.log('Operacao de processamento falhou', {
        event: 'monitor.document_processing_operation_failed',
        documentId,
        operation,
        jobId: context.jobId,
        attempt: context.attempt,
        durationMs: finishedAt - startedAt,
        error,
      });
      await appendProcessingStageReport({
        documentId,
        stage: operation,
        status: 'FAILED',
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(finishedAt).toISOString(),
        durationMs: finishedAt - startedAt,
        attempt: context.attempt,
        jobId: context.jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async measureStage<T>(
    documentId: string,
    stage: string,
    action: () => Promise<T>,
    context: DocumentWorkerContext,
    details?: Record<string, string | number | boolean | null>,
  ) {
    const startedAt = Date.now();
    const monotonicStartedAt = performance.now();
    const requestId = randomUUID();
    console.log('Etapa auxiliar iniciada', {
      event: 'document_stage.started', timestamp: new Date().toISOString(), service: 'worker',
      request_id: requestId, document_id: documentId, job_id: context.jobId ?? null,
      job_attempt: context.attempt ?? null, stage,
    });
    try {
      const result = await action();
      const finishedAt = Date.now();
      console.log('Etapa auxiliar concluída', {
        event: 'document_stage.completed', timestamp: new Date().toISOString(), service: 'worker',
        request_id: requestId, document_id: documentId, job_id: context.jobId ?? null,
        job_attempt: context.attempt ?? null, stage, outcome: 'completed',
        duration_ms: Math.round(performance.now() - monotonicStartedAt),
      });
      await appendProcessingStageReport({
        documentId,
        stage,
        status: 'READY',
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(finishedAt).toISOString(),
        durationMs: finishedAt - startedAt,
        attempt: context.attempt,
        jobId: context.jobId,
        details,
      });
      return result;
    } catch (error) {
      const finishedAt = Date.now();
      console.error('Etapa auxiliar falhou', {
        event: 'document_stage.failed', timestamp: new Date().toISOString(), service: 'worker',
        request_id: requestId, document_id: documentId, job_id: context.jobId ?? null,
        job_attempt: context.attempt ?? null, stage, outcome: 'failed', duration_ms: finishedAt - startedAt,
        error_code: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
        error_class: error instanceof Error ? error.name : 'UnknownError',
      });
      await appendProcessingStageReport({
        documentId,
        stage,
        status: 'FAILED',
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(finishedAt).toISOString(),
        durationMs: finishedAt - startedAt,
        attempt: context.attempt,
        jobId: context.jobId,
        details,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
}

function stageDetails(summary: Record<string, Prisma.InputJsonValue>) {
  const allowedKeys = [
    'chunkCount', 'batchCount', 'blockCount', 'questionCount', 'savedCount',
    'duplicateCount', 'candidateCount', 'status',
  ] as const;
  const details: Record<string, string | number | boolean | null> = {};
  for (const key of allowedKeys) {
    const value = summary[key];
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
      details[key] = value;
    }
  }
  return details;
}

export function isEligibleDocChunkerFallback(error: unknown): boolean {
  if (!(error instanceof DocChunkerClientError)) return false;
  if (error.statusCode !== undefined && error.statusCode >= 500) return true;
  return [
    'DOC_CHUNKER_NETWORK_ERROR', 'DOC_CHUNKER_TIMEOUT', 'DOC_CHUNKER_BODY_INTERRUPTED',
    'DOC_CHUNKER_INVALID_JSON', 'DOC_CHUNKER_INVALID_CONTRACT', 'DOC_CHUNKER_RESPONSE_TOO_LARGE',
  ].includes(error.code);
}

export function shouldUseDocChunker(tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS', source: 'pdfjs' | 'docling' | 'auto') {
  return tag === 'QUESTIONS' || (tag === 'KNOWLEDGE_BASE' && source !== 'pdfjs');
}

type QuestionCoverageChunk = { pages: number[]; text?: string; raw_text?: string };

export function verifyQuestionNativeCoverage(
  reference: Array<{ num: number; text: string; hasImages: boolean }>,
  pageCount: number,
  chunks: QuestionCoverageChunk[],
): boolean {
  if (pageCount < 1 || reference.length !== pageCount) return false;
  // Native coverage compares characters in reading order. NFKC normalizes
  // typographic variants while punctuation and repeated text stay significant.
  const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '');
  const byPage = new Map<number, string[]>();
  for (const chunk of chunks) {
    const text = normalize(chunk.raw_text ?? chunk.text ?? '');
    if (!text) continue;
    const [page] = chunk.pages;
    if (chunk.pages.length !== 1 || page === undefined || !Number.isInteger(page) || page < 1 || page > pageCount) return false;
    const parts = byPage.get(page) ?? [];
    parts.push(text);
    byPage.set(page, parts);
  }
  return reference.every((page, index) => {
    const expected = normalize(page.text);
    return page.num === index + 1 && !page.hasImages && expected.length > 0
      && byPage.get(page.num)?.join('') === expected;
  });
}

async function verifyQuestionCoverageFromPdf(
  pdfBytes: Uint8Array, pageCount: number, chunks: QuestionCoverageChunk[],
): Promise<boolean> {
  try {
    const reference = await extractPdfPagesWithLayout(new Uint8Array(pdfBytes));
    return verifyQuestionNativeCoverage(reference, pageCount, chunks);
  } catch {
    // If a native reference cannot be read, keep the existing warning.
    return false;
  }
}

export function assertQuestionParserPageCoverage(
  pageCount: number,
  chunks: QuestionCoverageChunk[],
  options: { visualAssetPages?: number[] } = {},
) {
  if (!Number.isInteger(pageCount) || pageCount < 1) throw new Error('QUESTIONS_DOC_CHUNKER_COVERAGE_INCOMPLETE: parser não informou uma contagem válida de páginas.');
  const represented = new Set<number>();
  for (const chunk of chunks) {
    for (const page of chunk.pages) {
      if (!Number.isInteger(page) || page < 1 || page > pageCount) throw new Error(`QUESTIONS_DOC_CHUNKER_COVERAGE_INVALID_PAGE: parser retornou página ${page}.`);
    }
    if (!(chunk.raw_text ?? chunk.text ?? '').trim()) continue;
    if (!chunk.pages.length) throw new Error('QUESTIONS_DOC_CHUNKER_COVERAGE_INVALID: chunk com texto sem página de origem.');
    for (const page of chunk.pages) represented.add(page);
  }
  const pagesWithoutText = Array.from({ length: pageCount }, (_, index) => index + 1).filter((page) => !represented.has(page));
  const visualAssetPages = new Set((options.visualAssetPages ?? []).filter((page) => Number.isInteger(page) && page >= 1 && page <= pageCount));
  const pagesWithoutTextWithVisualAssets = pagesWithoutText.filter((page) => visualAssetPages.has(page));
  const pagesWithoutTextUnclassified = pagesWithoutText.filter((page) => !visualAssetPages.has(page));
  return {
    coveredPages: represented.size, pageCount, textCoverage: 'UNVERIFIED' as const,
    pagesWithoutText, pagesWithoutTextWithVisualAssets, pagesWithoutTextUnclassified,
  };
}

export function resolveReusableQuestionCoverage(
  parseRunMetrics: unknown,
  chunks: QuestionCoverageChunk[],
) {
  const metrics = parseRunMetrics && typeof parseRunMetrics === 'object' && !Array.isArray(parseRunMetrics)
    ? parseRunMetrics as Record<string, unknown> : {};
  const pageCount = metrics.pageCount;
  const visualAssetPages = metrics.visualAssetPages;
  if (!Number.isInteger(pageCount) || (pageCount as number) < 1 || !Array.isArray(visualAssetPages)
    || visualAssetPages.some((page) => !Number.isInteger(page))) {
    return {
      coverage: null,
      warnings: ['QUESTIONS_TEXT_COVERAGE_UNVERIFIED', 'QUESTIONS_COVERAGE_REFERENCE_MISSING'],
    } as const;
  }
  const coverage = assertQuestionParserPageCoverage(pageCount as number, chunks, {
    visualAssetPages: visualAssetPages as number[],
  });
  const warnings: string[] = ['QUESTIONS_TEXT_COVERAGE_UNVERIFIED'];
  if (coverage.pagesWithoutText.length) warnings.push('QUESTIONS_PAGES_WITHOUT_TEXT');
  if (coverage.pagesWithoutTextUnclassified.length) warnings.push('QUESTIONS_PAGE_TEXT_UNCLASSIFIED');
  return { coverage, warnings } as const;
}

export function shouldParseVisualAssets(tag: 'KNOWLEDGE_BASE' | 'QUESTIONS' | 'FLASHCARDS', enabled: boolean) {
  return tag === 'QUESTIONS' || (enabled && tag === 'KNOWLEDGE_BASE');
}

function normalizeVisualProvenance(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const source = entry as Record<string, unknown>;
    return [{
      ...(typeof source.page === 'number' ? { page: source.page } : {}),
      ...(typeof source.item_ref === 'string' ? { item_ref: source.item_ref } : {}),
      ...(typeof source.reading_order === 'number' ? { reading_order: source.reading_order } : {}),
      ...(Array.isArray(source.bbox) && source.bbox.length === 4 && source.bbox.every((part) => typeof part === 'number')
        ? { bbox: source.bbox as number[] } : {}),
    }];
  });
}


/** Implementação Prisma do fence de documento (usar nas raízes de composição). */
export function createPrismaDocumentEntityFence(db: Parameters<typeof acquireEntityFence>[0]): DocumentEntityFence {
  return {
    acquire: (documentId, token) => acquireEntityFence(db, 'monitor_documents', documentId, token),
    release: (documentId, token) => releaseEntityFence(db, 'monitor_documents', documentId, token),
    renew: (documentId, token) => renewEntityFence(db, 'monitor_documents', documentId, token),
  };
}
