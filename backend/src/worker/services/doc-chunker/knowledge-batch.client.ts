import { createHash, randomUUID } from 'node:crypto';
import { markRepeatedFailure } from '../document-parser/repeated-failure.js';
import { Agent } from 'undici';

export const LONG_LIVED_PARSER_DISPATCHER_OPTIONS = {
  headersTimeout: 0,
  bodyTimeout: 0,
  connectTimeout: 0,
} as const;

export type KnowledgeBatchRequest = {
  documentId: string;
  runId: string;
  contentHash: string;
  configurationHash: string;
  pageStart: number;
  pageEnd: number;
  profile: Record<string, unknown>;
  /** Bytes do PDF (caminho antigo, até o limite de upload). Exclusivo com `source`. */
  fileName?: string;
  mimeType?: string;
  fileBytes?: Uint8Array;
  /** Original por referência no bucket de originais: o job lê direto do GCS, sem bytes na memória do worker. */
  source?: KnowledgeSourceRef;
  signal?: AbortSignal;
};

/** Referência ao original enviado direto ao GCS (contrato `document-original-ref/v1`). */
export type KnowledgeSourceRef = {
  version: 'document-original-ref/v1';
  provider: 'gcs';
  bucket: string;
  objectKey: string;
  /** Geração GCS em decimal; o job lê exatamente esta versão. */
  generation: string;
  sizeBytes: number;
  sha256: string;
};

export type KnowledgeInspectPage = { pageNumber: number; widthPoints: number; heightPoints: number; nativeCharacterCount: number };
export type KnowledgeInspectResult = { contentHash: string; sizeBytes: number; pageCount: number; pages: KnowledgeInspectPage[] };

/** Códigos de falha que o parser/adaptador pode devolver e que o planejador de lotes entende. */
export const KNOWN_BATCH_FAILURE_CODES = [
  'CLOUD_RUN_EXECUTION_TIMEOUT', 'CLOUD_RUN_EXECUTION_NON_ZERO_EXIT_CODE',
  'CLOUD_RUN_EXECUTION_CANCELLED', 'CLOUD_RUN_EXECUTION_FAILED', 'JOB_TIMEOUT', 'JOB_QUEUE_TIMEOUT', 'CLOUD_RUN_HTTP_429', 'CLOUD_RUN_HTTP_503', 'SUBMISSION_LOST',
  'BATCH_TIMEOUT', 'BATCH_PROCESS_KILLED', 'BATCH_OUT_OF_MEMORY', 'BATCH_PROCESS_FAILED',
  'OUTPUT_TOO_LARGE', 'INPUT_HASH_MISMATCH', 'INPUT_TOO_LARGE', 'INVALID_PDF', 'SOURCE_NOT_ALLOWED',
] as const;

export type KnowledgeBatchPage = {
  pageNumber: number;
  status: 'CONVERTED' | 'VERIFIED_BLANK' | 'FAILED';
  characterCount: number;
  layoutItemCount: number;
  imageCount: number;
  errors: string[];
  blankEvidence?: string;
  /** Página sem texto na primeira leitura: recuperado pelo OCR de página inteira, ou só imagem (avisada ao professor). */
  textRecognition?: 'NOT_RECOGNIZED' | 'RECOVERED_FULL_PAGE_OCR';
  ocrEvidence?: {
    requested: boolean;
    reason: string;
    nativeCharacterCount: number | null;
    recognizedOcrLineCount: number | null;
    effective: 'OBSERVED' | 'NOT_OBSERVED' | 'UNKNOWN';
  };
};

export type KnowledgeBatchManifest = {
  schemaVersion: string;
  documentId: string;
  runId: string;
  contentHash: string;
  configurationHash: string;
  parserVersion: string;
  pageStart: number;
  pageEnd: number;
  pages: KnowledgeBatchPage[];
  files: Array<{ path: string; sha256: string; contentBase64: string }>;
  conversionMs?: number;
  peakRssBytes?: number;
  peakRssScope?: string;
};

export type KnowledgeBatchResponse = {
  manifest: KnowledgeBatchManifest;
  artifact: Buffer;
  artifactChecksum: string;
  durationMs: number;
};

export class KnowledgeBatchClientError extends Error {
  /** Páginas que o parser marcou como FAILED (só em PARTIAL_BATCH). */
  failedPages?: number[];
  constructor(readonly code: string, message: string, readonly statusCode?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'KnowledgeBatchClientError';
  }
}

export type KnowledgeBatchClientOptions = {
  baseUrl: string;
  serviceToken: string;
  requestTimeoutMs: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
  requestIdFactory?: (input: KnowledgeBatchRequest) => string;
  createDispatcher?: (options: typeof LONG_LIVED_PARSER_DISPATCHER_OPTIONS) => Agent;
};

/** Calls the versioned parser endpoint and rejects partial or unverifiable results. */
export class KnowledgeBatchClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: KnowledgeBatchClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async convert(input: KnowledgeBatchRequest): Promise<KnowledgeBatchResponse> {
    validateRequest(input);
    if (input.fileBytes) {
      const actualHash = createHash('sha256').update(input.fileBytes).digest('hex');
      if (actualHash !== input.contentHash) throw new KnowledgeBatchClientError('CONTENT_HASH_MISMATCH', 'O PDF mudou antes da conversão em lote.');
    }

    const requestId = (this.options.requestIdFactory ?? randomUUID)(input);
    const form = new FormData();
    form.append('request', JSON.stringify({
      documentId: input.documentId, runId: input.runId, contentHash: input.contentHash,
      configurationHash: input.configurationHash, pageStart: input.pageStart, pageEnd: input.pageEnd,
      profile: input.profile,
    }));
    if (input.source) form.append('source', JSON.stringify(input.source));
    else form.append('file', new Blob([Buffer.from(input.fileBytes!)], { type: input.mimeType }), input.fileName);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    const dispatcher = this.options.createDispatcher?.(LONG_LIVED_PARSER_DISPATCHER_OPTIONS)
      ?? new Agent(LONG_LIVED_PARSER_DISPATCHER_OPTIONS);
    let requestCompleted = false;
    try {
      const requestInit: RequestInit & { dispatcher: Agent } = {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.options.serviceToken}`, 'X-Request-Id': requestId },
        body: form,
        signal,
        dispatcher,
      };
      const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/$/, '')}/knowledge/batch/v1`, requestInit);
      if (!response.ok) {
        let reason = 'PARSER_HTTP_ERROR';
        try {
          const body: unknown = JSON.parse((await readBounded(response, 8192)).toString('utf8'));
          if (isRecord(body) && isRecord(body.error) && typeof body.error.code === 'string'
            && (KNOWN_BATCH_FAILURE_CODES as readonly string[]).includes(body.error.code)) {
            reason = body.error.code;
          }
        } catch { /* Unknown or oversized error bodies remain generic. */ }
        throw markRepeatedFailure(new KnowledgeBatchClientError(reason, 'O parser recusou a conversão em lote.', response.status), response);
      }
      if (response.headers.get('X-Request-Id') !== requestId) throw new KnowledgeBatchClientError('REQUEST_ID_MISMATCH', 'A resposta do parser não corresponde à solicitação.', response.status);
      const mediaType = response.headers.get('Content-Type')?.split(';')[0]?.trim();
      if (mediaType !== 'application/vnd.knowledge-batch.v1+json') throw new KnowledgeBatchClientError('INVALID_CONTENT_TYPE', 'O parser retornou um formato inesperado.', response.status);
      const bytes = await readBounded(response, this.options.maxResponseBytes ?? 64 * 1024 * 1024);
      let decoded: unknown;
      try { decoded = JSON.parse(bytes.toString('utf8')); }
      catch (error) { throw new KnowledgeBatchClientError('INVALID_JSON', 'O resultado do parser não é JSON válido.', response.status, error); }
      const parsed = validateResponse(decoded, input);
      requestCompleted = true;
      return parsed;
    } catch (error) {
      if (error instanceof KnowledgeBatchClientError) throw error;
      if (controller.signal.aborted) throw new KnowledgeBatchClientError('PARSER_TIMEOUT_OR_ABORT', 'A conversão em lote expirou ou foi cancelada.', undefined, error);
      throw new KnowledgeBatchClientError('PARSER_NETWORK_ERROR', 'Falha de comunicação com o parser.', undefined, error);
    } finally {
      clearTimeout(timeout);
      try {
        if (requestCompleted) await dispatcher.close();
        else await dispatcher.destroy();
      } catch {
        // Dispatcher cleanup must not replace the parser result or its original error.
      }
    }
  }

  /** Inspeção leve do original por referência: contagem de páginas, tamanho e texto nativo por página, sem Docling. */
  async inspect(input: { documentId: string; requestId: string; source: KnowledgeSourceRef; signal?: AbortSignal }): Promise<KnowledgeInspectResult> {
    if (!isUuid(input.documentId) || !isUuid(input.requestId)) throw new Error('IDs inválidos para inspeção.');
    validateSource(input.source, input.source.sha256);
    const form = new FormData();
    form.append('source', JSON.stringify(input.source));
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl.replace(/\/$/, '')}/knowledge/inspect/v1`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.serviceToken}`, 'X-Request-Id': input.requestId,
          'X-Document-Id': input.documentId, 'X-Expected-SHA256': input.source.sha256,
        },
        body: form,
        signal,
      });
      if (!response.ok) {
        let reason = 'PARSER_HTTP_ERROR';
        try {
          const body: unknown = JSON.parse((await readBounded(response, 8192)).toString('utf8'));
          if (isRecord(body) && isRecord(body.error) && typeof body.error.code === 'string' && (KNOWN_BATCH_FAILURE_CODES as readonly string[]).includes(body.error.code)) reason = body.error.code;
        } catch { /* corpo desconhecido continua genérico */ }
        throw markRepeatedFailure(new KnowledgeBatchClientError(reason, 'O parser recusou a inspeção do original.', response.status), response);
      }
      if (response.headers.get('X-Request-Id') !== input.requestId) throw new KnowledgeBatchClientError('REQUEST_ID_MISMATCH', 'A resposta do parser não corresponde à solicitação.', response.status);
      if (response.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/vnd.knowledge-inspect.v1+json') throw new KnowledgeBatchClientError('INVALID_CONTENT_TYPE', 'O parser retornou um formato inesperado.', response.status);
      let decoded: unknown;
      try { decoded = JSON.parse((await readBounded(response, 16 * 1024 * 1024)).toString('utf8')); }
      catch (error) { if (error instanceof KnowledgeBatchClientError) throw error; throw new KnowledgeBatchClientError('INVALID_JSON', 'A inspeção não retornou JSON válido.', response.status, error); }
      return validateInspect(decoded, input.source);
    } catch (error) {
      if (error instanceof KnowledgeBatchClientError) throw error;
      if (controller.signal.aborted) throw new KnowledgeBatchClientError('PARSER_TIMEOUT_OR_ABORT', 'A inspeção expirou ou foi cancelada.', undefined, error);
      throw new KnowledgeBatchClientError('PARSER_NETWORK_ERROR', 'Falha de comunicação com o parser.', undefined, error);
    } finally {
      clearTimeout(timeout);
    }
  }
}

const SOURCE_KEY = /^[A-Za-z0-9._/-]{1,512}$/;

function validateSource(source: KnowledgeSourceRef | undefined, contentHash: string) {
  if (!source || source.version !== 'document-original-ref/v1' || source.provider !== 'gcs'
    || !/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(source.bucket)
    || !SOURCE_KEY.test(source.objectKey) || source.objectKey.split('/').some((part) => part === '' || part === '.' || part === '..')
    || !/^[1-9]\d{0,18}$/.test(source.generation) || !Number.isSafeInteger(Number(source.generation))
    || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes <= 0
    || !/^[a-f0-9]{64}$/.test(source.sha256) || source.sha256 !== contentHash.toLowerCase()) {
    throw new Error('Referência de original inválida para conversão em lote.');
  }
}

function validateInspect(value: unknown, source: KnowledgeSourceRef): KnowledgeInspectResult {
  if (!isRecord(value) || value.schemaVersion !== 'knowledge-inspect-v1' || value.contentHash !== source.sha256 || value.sizeBytes !== source.sizeBytes
    || !Number.isInteger(value.pageCount) || (value.pageCount as number) < 1 || !Array.isArray(value.pages) || value.pages.length !== value.pageCount) {
    throw new KnowledgeBatchClientError('INVALID_INSPECT_RESULT', 'A inspeção do original não corresponde ao arquivo esperado.');
  }
  const pages = value.pages.map((page, index) => {
    if (!isRecord(page) || page.pageNumber !== index + 1 || typeof page.widthPoints !== 'number' || typeof page.heightPoints !== 'number'
      || !(page.widthPoints > 0) || !(page.heightPoints > 0) || !Number.isInteger(page.nativeCharacterCount) || (page.nativeCharacterCount as number) < 0) {
      throw new KnowledgeBatchClientError('INVALID_INSPECT_RESULT', 'A inspeção contém dados de página inválidos.');
    }
    return { pageNumber: index + 1, widthPoints: page.widthPoints, heightPoints: page.heightPoints, nativeCharacterCount: page.nativeCharacterCount as number };
  });
  return { contentHash: source.sha256, sizeBytes: source.sizeBytes, pageCount: pages.length, pages };
}

function validateRequest(input: KnowledgeBatchRequest) {
  if (!isUuid(input.documentId) || !isUuid(input.runId)) throw new Error('IDs inválidos para conversão em lote.');
  if (!/^[a-f0-9]{64}$/i.test(input.contentHash) || !/^[a-f0-9]{64}$/i.test(input.configurationHash)) throw new Error('Hashes inválidos para conversão em lote.');
  if (!Number.isInteger(input.pageStart) || input.pageStart < 1 || !Number.isInteger(input.pageEnd) || input.pageEnd < input.pageStart) throw new Error('Intervalo de páginas inválido.');
  if (input.source) {
    if (input.fileBytes) throw new Error('Use bytes ou referência do original, não os dois.');
    validateSource(input.source, input.contentHash);
    return;
  }
  if (!input.fileBytes?.byteLength || !input.fileName?.trim() || !input.mimeType) throw new Error('Arquivo inválido para conversão em lote.');
}

function validateResponse(value: unknown, input: KnowledgeBatchRequest): KnowledgeBatchResponse {
  if (!isRecord(value) || !isRecord(value.manifest) || typeof value.durationMs !== 'number' || value.durationMs < 0) throw new KnowledgeBatchClientError('INVALID_MANIFEST', 'O resultado do parser não contém manifest válido.');
  const manifest = value.manifest as unknown as KnowledgeBatchManifest;
  if (manifest.schemaVersion !== 'knowledge-batch-v1') {
    throw new KnowledgeBatchClientError('UNSUPPORTED_MANIFEST_SCHEMA', 'A versão do manifest do parser não é suportada.');
  }
  if (manifest.documentId !== input.documentId || manifest.runId !== input.runId || manifest.contentHash !== input.contentHash || manifest.configurationHash !== input.configurationHash || manifest.pageStart !== input.pageStart || manifest.pageEnd !== input.pageEnd || typeof manifest.schemaVersion !== 'string' || typeof manifest.parserVersion !== 'string' || !Array.isArray(manifest.pages) || !Array.isArray(manifest.files)) {
    throw new KnowledgeBatchClientError('MANIFEST_IDENTITY_MISMATCH', 'A identidade ou o intervalo do manifest não corresponde à solicitação.');
  }
  const expectedCount = input.pageEnd - input.pageStart + 1;
  if (manifest.pages.length !== expectedCount) throw new KnowledgeBatchClientError('INCOMPLETE_PAGE_COVERAGE', 'O parser não contabilizou todas as páginas solicitadas.');
  const pages = new Map<number, KnowledgeBatchPage>();
  const failedPages: number[] = [];
  for (const page of manifest.pages) {
    if (!isRecord(page) || !Number.isInteger(page.pageNumber) || page.pageNumber < input.pageStart || page.pageNumber > input.pageEnd || pages.has(page.pageNumber)
      || !['CONVERTED', 'VERIFIED_BLANK', 'FAILED'].includes(page.status)
      || !Number.isInteger(page.characterCount) || !Number.isInteger(page.layoutItemCount) || !Number.isInteger(page.imageCount)
      || !Array.isArray(page.errors) || page.errors.some((entry) => typeof entry !== 'string')) {
      throw new KnowledgeBatchClientError('INVALID_PAGE_MANIFEST', 'O manifest contém dados de página inválidos.');
    }
    if (page.status === 'FAILED') failedPages.push(page.pageNumber);
    if (page.status === 'VERIFIED_BLANK' && (typeof page.blankEvidence !== 'string' || !page.blankEvidence.trim())) throw new KnowledgeBatchClientError('UNVERIFIED_BLANK_PAGE', 'Uma página vazia não possui evidência verificável.');
    pages.set(page.pageNumber, page);
  }
  for (let page = input.pageStart; page <= input.pageEnd; page++) if (!pages.has(page)) throw new KnowledgeBatchClientError('INCOMPLETE_PAGE_COVERAGE', 'Há lacunas no intervalo de páginas do manifest.');
  if (failedPages.length) {
    const error = new KnowledgeBatchClientError('PARTIAL_BATCH', `O parser marcou como falha a(s) página(s) ${failedPages.sort((a, b) => a - b).join(', ')}.`);
    error.failedPages = failedPages;
    throw error;
  }
  const artifactFiles: Array<{ path: string; sha256: string; content: Buffer }> = [];
  for (const file of manifest.files) {
    if (!isRecord(file) || typeof file.path !== 'string' || !/^[a-f0-9]{64}$/i.test(file.sha256) || typeof file.contentBase64 !== 'string') throw new KnowledgeBatchClientError('INVALID_ARTIFACT_ENTRY', 'O pacote contém um artefato inválido.');
    const decoded = Buffer.from(file.contentBase64, 'base64');
    if (decoded.toString('base64') !== file.contentBase64 || createHash('sha256').update(decoded).digest('hex') !== file.sha256.toLowerCase()) throw new KnowledgeBatchClientError('ARTIFACT_CHECKSUM_MISMATCH', 'O checksum de um artefato não confere.');
    artifactFiles.push({ path: file.path, sha256: file.sha256.toLowerCase(), content: decoded });
  }
  const artifact = Buffer.from(JSON.stringify(artifactFiles.map(({ path, sha256, content }) => ({ path, sha256, contentBase64: content.toString('base64') }))));
  const artifactChecksum = createHash('sha256').update(artifact).digest('hex');
  if (typeof value.artifactChecksum !== 'string' || value.artifactChecksum.toLowerCase() !== artifactChecksum) throw new KnowledgeBatchClientError('PACKAGE_CHECKSUM_MISMATCH', 'O checksum do pacote do parser não confere.');
  return { manifest, artifact, artifactChecksum, durationMs: value.durationMs };
}

async function readBounded(response: Response, maxBytes: number) {
  if (!response.body) throw new KnowledgeBatchClientError('EMPTY_RESPONSE', 'O parser retornou resposta vazia.');
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); throw new KnowledgeBatchClientError('RESPONSE_TOO_LARGE', 'O resultado do parser excede o limite permitido.'); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }
function isUuid(value: string) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
