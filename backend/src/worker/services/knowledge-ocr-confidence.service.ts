import { createHash } from 'node:crypto';
import type { KnowledgeLayoutPage } from './knowledge-document.assembler.js';

export const OCR_CONFIDENCE_POLICY = 'required-v1' as const;
export const OCR_CONFIDENCE_SCHEMA_VERSION = 'ocr-confidence-v1' as const;

export type OcrConfidenceDiagnosticCode =
  | 'OCR_CONFIDENCE_REQUIRED'
  | 'OCR_CONFIDENCE_SCHEMA_UNSUPPORTED'
  | 'OCR_CONFIDENCE_INVALID'
  | 'OCR_CONFIDENCE_POLICY_MISMATCH'
  | 'OCR_CONFIDENCE_ATTRIBUTION_AMBIGUOUS'
  | 'OCR_CONFIDENCE_ORIGIN_INCOMPATIBLE'
  | 'OCR_CONFIDENCE_ITEM_UNATTRIBUTABLE';

/** Blocking diagnostics keep the whole generation in staging (invisible) — absence of evidence is never high confidence. */
export type OcrConfidenceDiagnostic = {
  code: OcrConfidenceDiagnosticCode;
  pageNumber: number;
  externalIndex: number | null;
  elementType: string | null;
  message: string;
};

export class OcrConfidenceDiagnosticError extends Error {
  constructor(readonly diagnostics: OcrConfidenceDiagnostic[]) {
    const summary = diagnostics
      .map((diagnostic) => `página ${diagnostic.pageNumber}${diagnostic.externalIndex !== null ? ` elemento ${diagnostic.externalIndex}` : ''}: ${diagnostic.message}`)
      .join('; ');
    super(`Evidência de confiança OCR insuficiente; a publicação permanece pendente — ${summary}`);
    this.name = 'OcrConfidenceDiagnosticError';
  }
}

/** Non-blocking per-element review signal: the content exists but is uncertain and must not reach the RAG until decided. */
export type OcrReviewFlag = {
  code: 'OCR_LOW_CONFIDENCE' | 'FORMULA_READING_UNCERTAIN' | 'FORMULA_NOT_RENDERABLE' | 'CONTENT_UNREADABLE';
  batchKey: string;
  pageNumber: number;
  externalIndex: number;
  elementType: string;
  minConfidence: number;
  reviewThreshold: number;
  lineRefs: string[];
  textSha256: string | null;
};

export type OcrReviewKey = string;
export const ocrReviewKey = (batchKey: string, pageNumber: number, externalIndex: number): OcrReviewKey =>
  `${batchKey}:${pageNumber}:${externalIndex}`;

export type OcrConfidencePolicyResult = {
  diagnostics: OcrConfidenceDiagnostic[];
  reviewFlags: Map<OcrReviewKey, OcrReviewFlag>;
};

type SidecarPage = {
  pageNumber: number;
  ocrAttempted: boolean;
  items: Array<{
    externalIndex: number;
    textSha256: string | null;
    bbox: number[] | null;
    coordOrigin: string | null;
    source: string;
    lineRefs: string[];
    minConfidence: number | null;
    confidenceStatus: string;
  }>;
};

type Sidecar = {
  schemaVersion: string;
  reviewThreshold: number;
  pages: SidecarPage[];
};

/**
 * Materializer-side enforcement of the OCR confidence contract (spec 2026-11-30-ocr-confidence-review):
 *
 * - Legacy packages (no `ocrConfidencePolicy` in the manifest, no sidecar) keep the legacy path unchanged.
 * - Packages declaring the policy must ship a checksum-verified `ocr-confidence.json` (schema `ocr-confidence-v1`);
 *   a missing, unreadable or unknown-version sidecar blocks staging.
 * - On OCR/mixed pages every final layout item needs a verifiable classification: the sidecar entry must match the
 *   element's page/externalIndex and, whenever the element carries text, the exact sha256 of that final text.
 *   Association is never assumed from order or proximity.
 * - Low confidence (`confidenceStatus: BELOW_THRESHOLD`) is a review signal, not a failure: it flags the affected
 *   elements so only their chunks stay out of the RAG; the intact elements of the document publish normally.
 */
export function applyOcrConfidencePolicy(input: {
  policy: unknown;
  sidecarBytes: Buffer | undefined;
  pages: KnowledgeLayoutPage[];
  batchKey: string;
  batchPageNumbers: number[];
  /** Política exigida pelo perfil persistido da execução; quando informada, drift fecha a publicação. */
  runOcrConfidencePolicy?: string | null;
  runOcrReviewThreshold?: number | null;
}): OcrConfidencePolicyResult {
  const diagnostics: OcrConfidenceDiagnostic[] = [];
  const reviewFlags = new Map<OcrReviewKey, OcrReviewFlag>();
  const fallbackPage = input.batchPageNumbers[0] ?? 0;

  if (input.runOcrConfidencePolicy !== undefined) {
    // Confere o manifest contra o perfil da execução (spec §5): backend exige e parser omitiu,
    // ou parser emitiu política que a execução nunca pediu — ambos são drift e bloqueiam.
    const manifestPolicy = input.policy === undefined || input.policy === null ? null : String(input.policy);
    const runPolicy = input.runOcrConfidencePolicy === undefined || input.runOcrConfidencePolicy === null
      ? null
      : String(input.runOcrConfidencePolicy);
    if (manifestPolicy !== runPolicy) {
      diagnostics.push({
        code: manifestPolicy === null ? 'OCR_CONFIDENCE_REQUIRED' : 'OCR_CONFIDENCE_POLICY_MISMATCH',
        pageNumber: fallbackPage, externalIndex: null, elementType: null,
        message: manifestPolicy === null
          ? `O perfil da execução exige política de confiança OCR (${JSON.stringify(runPolicy)}), mas o checkpoint foi emitido sem declará-la.`
          : `O checkpoint declara política de confiança OCR (${JSON.stringify(manifestPolicy)}) que o perfil da execução não exige (${JSON.stringify(runPolicy)}).`,
      });
      return { diagnostics, reviewFlags };
    }
  }

  if (input.policy === undefined || input.policy === null) {
    // Caminho legado: pacote antigo sem política declarada não é retroativamente validado como OCR.
    return { diagnostics, reviewFlags };
  }
  if (input.policy !== OCR_CONFIDENCE_POLICY) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_SCHEMA_UNSUPPORTED', pageNumber: input.batchPageNumbers[0] ?? 0, externalIndex: null, elementType: null,
      message: `Política de confiança OCR não suportada: ${JSON.stringify(input.policy)}.`,
    });
    return { diagnostics, reviewFlags };
  }
  if (!input.sidecarBytes) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_REQUIRED', pageNumber: input.batchPageNumbers[0] ?? 0, externalIndex: null, elementType: null,
      message: 'Política obrigatória de confiança OCR declarada, mas o pacote não contém ocr-confidence.json.',
    });
    return { diagnostics, reviewFlags };
  }

  const sidecar = parseSidecar(input.sidecarBytes, diagnostics, fallbackPage);
  if (!sidecar) return { diagnostics, reviewFlags };
  if (typeof input.runOcrReviewThreshold === 'number' && Number.isFinite(input.runOcrReviewThreshold)
    && Math.abs(sidecar.reviewThreshold - input.runOcrReviewThreshold) > 1e-9) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_POLICY_MISMATCH', pageNumber: fallbackPage, externalIndex: null, elementType: null,
      message: `reviewThreshold do sidecar (${sidecar.reviewThreshold}) diverge do threshold do perfil da execução (${input.runOcrReviewThreshold}); o gate precisa ser determinístico.`,
    });
    return { diagnostics, reviewFlags };
  }

  const sidecarPages = new Map(sidecar.pages.map((page) => [page.pageNumber, page]));
  for (const pageNumber of input.batchPageNumbers) {
    const page = input.pages.find((candidate) => candidate.pageNumber === pageNumber);
    if (!page) continue; // coverage of page presence is validated elsewhere
    const sidecarPage = sidecarPages.get(pageNumber);
    if (!sidecarPage) {
      diagnostics.push({
        code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: null, elementType: null,
        message: 'Sidecar de confiança OCR não contém a página do lote; cobertura incoerente.',
      });
      continue;
    }
    if (typeof sidecarPage.ocrAttempted !== 'boolean') {
      diagnostics.push({
        code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: null, elementType: null,
        message: 'Sidecar declara valor inválido para ocrAttempted.',
      });
      continue;
    }

    const itemsByExternalIndex = new Map<number, SidecarPage['items'][number]>();
    for (const item of sidecarPage.items) {
      if (itemsByExternalIndex.has(item.externalIndex)) {
        diagnostics.push({
          code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: item.externalIndex, elementType: null,
          message: 'Sidecar repete externalIndex na página; atribuição não é verificável.',
        });
        continue;
      }
      itemsByExternalIndex.set(item.externalIndex, item);
    }

    const bboxOrigins = new Set<string>();
    for (const item of sidecarPage.items) {
      if (item.bbox && item.coordOrigin) bboxOrigins.add(item.coordOrigin);
    }

    for (const element of page.elements) {
      const elementType = element.type.toUpperCase();
      const item = itemsByExternalIndex.get(element.externalIndex);
      if (!item) {
        if (sidecarPage.ocrAttempted) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_ITEM_UNATTRIBUTABLE', pageNumber, externalIndex: element.externalIndex, elementType,
            message: 'Página OCR sem classificação verificável para o elemento do layout.',
          });
        }
        continue;
      }
      if (!['NATIVE', 'OCR', 'MIXED'].includes(item.source)) {
        diagnostics.push({
          code: 'OCR_CONFIDENCE_ITEM_UNATTRIBUTABLE', pageNumber, externalIndex: element.externalIndex, elementType,
          message: `Fonte do item não é verificável (${JSON.stringify(item.source)}); score presumido não é aceito.`,
        });
        continue;
      }
      // Falha fechada na associação: o texto final do elemento deve corresponder ao hash declarado no sidecar.
      const elementText = typeof element.text === 'string' ? element.text : '';
      if (elementText.trim() && item.textSha256) {
        const actualHash = sha256Utf8(elementText);
        if (actualHash !== item.textSha256.toLowerCase()) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_ATTRIBUTION_AMBIGUOUS', pageNumber, externalIndex: element.externalIndex, elementType,
            message: 'Hash do texto final diverge do declarado no sidecar; associação não é verificável.',
          });
          continue;
        }
      } else if (sidecarPage.ocrAttempted && item.source !== 'NATIVE') {
        diagnostics.push({
          code: 'OCR_CONFIDENCE_ITEM_UNATTRIBUTABLE', pageNumber, externalIndex: element.externalIndex, elementType,
          message: 'Item do sidecar declara conteúdo OCR, mas o elemento do layout não possui texto final comparável.',
        });
        continue;
      }
      if (sidecarPage.ocrAttempted && item.source !== 'NATIVE') {
        if (item.minConfidence === null || !isValidConfidence(item.minConfidence)) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: element.externalIndex, elementType,
            message: 'minConfidence ausente, NaN ou fora de [0,1]; ausência nunca é tratada como alta confiança.',
          });
          continue;
        }
        // O estado declarado precisa ser coerente com o score e o threshold; o gate nunca confia só no rótulo.
        if (item.confidenceStatus !== 'OK' && item.confidenceStatus !== 'BELOW_THRESHOLD') {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: element.externalIndex, elementType,
            message: `confidenceStatus desconhecido (${JSON.stringify(item.confidenceStatus)}); estado sem gate determinístico.`,
          });
          continue;
        }
        const belowThreshold = item.minConfidence < sidecar.reviewThreshold;
        if ((item.confidenceStatus === 'OK' && belowThreshold) || (item.confidenceStatus === 'BELOW_THRESHOLD' && !belowThreshold)) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: element.externalIndex, elementType,
            message: `confidenceStatus incoerente com o score: minConfidence ${item.minConfidence} e threshold ${sidecar.reviewThreshold} não autorizam ${JSON.stringify(item.confidenceStatus)}.`,
          });
          continue;
        }
        // Evidência obrigatória: item OCR sem linhas vinculadas ou sem geometria verificável falha fechado.
        if (item.lineRefs.length === 0) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: element.externalIndex, elementType,
            message: 'Item OCR sem lineRefs; a confiança declarada não possui evidência de linha que a sustente.',
          });
          continue;
        }
        if (!item.bbox) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: element.externalIndex, elementType,
            message: 'Item OCR sem bbox verificável; a geometria da evidência é obrigatória.',
          });
          continue;
        }
        if (!item.coordOrigin) {
          diagnostics.push({
            code: 'OCR_CONFIDENCE_ORIGIN_INCOMPATIBLE', pageNumber, externalIndex: element.externalIndex, elementType,
            message: 'Item do sidecar com bbox, mas sem coord_origin verificável.',
          });
          continue;
        }
      }
      if (item.confidenceStatus === 'BELOW_THRESHOLD') {
        const minConfidence = item.minConfidence;
        if (minConfidence !== null && isValidConfidence(minConfidence)) {
          reviewFlags.set(ocrReviewKey(input.batchKey, pageNumber, element.externalIndex), {
            code: 'OCR_LOW_CONFIDENCE', batchKey: input.batchKey, pageNumber, externalIndex: element.externalIndex,
            elementType, minConfidence, reviewThreshold: sidecar.reviewThreshold, lineRefs: item.lineRefs,
            textSha256: item.textSha256,
          });
        }
      }
    }
  }

  return { diagnostics, reviewFlags };
}

function parseSidecar(bytes: Buffer, diagnostics: OcrConfidenceDiagnostic[], fallbackPage: number): Sidecar | null {
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); } catch {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_INVALID', pageNumber: fallbackPage, externalIndex: null, elementType: null,
      message: 'ocr-confidence.json não é JSON válido.',
    });
    return null;
  }
  if (!isRecord(value)) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_INVALID', pageNumber: fallbackPage, externalIndex: null, elementType: null,
      message: 'ocr-confidence.json não é um objeto.',
    });
    return null;
  }
  if (value.schemaVersion !== OCR_CONFIDENCE_SCHEMA_VERSION) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_SCHEMA_UNSUPPORTED', pageNumber: fallbackPage, externalIndex: null, elementType: null,
      message: `Versão de schema do sidecar não suportada: ${JSON.stringify(value.schemaVersion)}.`,
    });
    return null;
  }
  if (!isValidConfidence(value.reviewThreshold)) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_INVALID', pageNumber: fallbackPage, externalIndex: null, elementType: null,
      message: 'reviewThreshold ausente ou fora de [0,1]; o gate precisa ser determinístico.',
    });
    return null;
  }
  if (!Array.isArray(value.pages)) {
    diagnostics.push({
      code: 'OCR_CONFIDENCE_INVALID', pageNumber: fallbackPage, externalIndex: null, elementType: null,
      message: 'Sidecar sem lista de páginas.',
    });
    return null;
  }
  const pages: SidecarPage[] = [];
  const seenPages = new Set<number>();
  for (const raw of value.pages) {
    if (!isRecord(raw) || !Number.isInteger(raw.pageNumber) || typeof raw.ocrAttempted !== 'boolean' || !Array.isArray(raw.items)) {
      diagnostics.push({
        code: 'OCR_CONFIDENCE_INVALID', pageNumber: Number.isInteger((raw as Record<string, unknown>)?.pageNumber) ? Number(raw.pageNumber) : fallbackPage,
        externalIndex: null, elementType: null, message: 'Página inválida no sidecar de confiança OCR.',
      });
      return null;
    }
    const pageNumber = Number(raw.pageNumber);
    if (seenPages.has(pageNumber)) {
      diagnostics.push({
        code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: null, elementType: null,
        message: 'Sidecar repete página; cobertura não é verificável.',
      });
      return null;
    }
    seenPages.add(pageNumber);
    const items: SidecarPage['items'] = [];
    for (const rawItem of raw.items) {
      if (!isRecord(rawItem) || !Number.isInteger(rawItem.externalIndex)) {
        diagnostics.push({
          code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: null, elementType: null,
          message: 'Item inválido no sidecar de confiança OCR.',
        });
        return null;
      }
      const minConfidence = rawItem.minConfidence === null || rawItem.minConfidence === undefined
        ? null
        : (typeof rawItem.minConfidence === 'number' && isValidConfidence(rawItem.minConfidence) ? rawItem.minConfidence : Number.NaN);
      items.push({
        externalIndex: Number(rawItem.externalIndex),
        textSha256: typeof rawItem.textSha256 === 'string' && /^[a-f0-9]{64}$/i.test(rawItem.textSha256) ? rawItem.textSha256.toLowerCase() : null,
        bbox: numericBbox(rawItem.bbox),
        coordOrigin: typeof rawItem.coordOrigin === 'string' ? rawItem.coordOrigin : null,
        source: typeof rawItem.source === 'string' ? rawItem.source : 'UNKNOWN',
        lineRefs: Array.isArray(rawItem.lineRefs) && rawItem.lineRefs.every((ref: unknown) => typeof ref === 'string') ? rawItem.lineRefs as string[] : [],
        minConfidence: rawItem.minConfidence === null || rawItem.minConfidence === undefined ? null : Number(rawItem.minConfidence),
        confidenceStatus: typeof rawItem.confidenceStatus === 'string' ? rawItem.confidenceStatus : '',
      });
      if (minConfidence !== null && Number.isNaN(minConfidence)) {
        diagnostics.push({
          code: 'OCR_CONFIDENCE_INVALID', pageNumber, externalIndex: Number(rawItem.externalIndex), elementType: null,
          message: 'minConfidence declarado com valor NaN ou fora de [0,1].',
        });
      }
    }
    pages.push({ pageNumber, ocrAttempted: raw.ocrAttempted, items });
  }
  return { schemaVersion: OCR_CONFIDENCE_SCHEMA_VERSION, reviewThreshold: Number(value.reviewThreshold), pages };
}

/**
 * Chunks whose provenance touches a low-confidence element stay out of embedding and the RAG
 * (REVIEW_REQUIRED); a mixed chunk never leaks its uncertain part. Pure and deterministic so
 * retakes of the same checkpoint produce identical partitions.
 */
export function selectReviewRequiredChunks(
  chunks: Array<{ chunkIndex: number; provenance: Array<{ page: number; externalIndex: number; batchKey: string }> }>,
  reviewFlags: Map<OcrReviewKey, OcrReviewFlag>,
): Set<number> {
  const pending = new Set<number>();
  for (const chunk of chunks) {
    if (chunk.provenance.some((source) => reviewFlags.has(ocrReviewKey(source.batchKey, source.page, source.externalIndex)))) {
      pending.add(chunk.chunkIndex);
    }
  }
  return pending;
}

function isValidConfidence(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function sha256Utf8(value: string) { return createHash('sha256').update(value, 'utf8').digest('hex'); }

function numericBbox(value: unknown): number[] | null {
  return Array.isArray(value) && value.length === 4 && value.every((part) => typeof part === 'number' && Number.isFinite(part))
    ? value as number[]
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)); }
