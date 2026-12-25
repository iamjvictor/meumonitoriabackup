import type { KnowledgeInspectPage } from './doc-chunker/knowledge-batch.client.js';

export type PlannedBatch = { pageStart: number; pageEnd: number };

export type KnowledgeBatchPlanOptions = {
  /** Máximo de páginas com texto nativo por lote (KNOWLEDGE_BATCH_SIZE). */
  maxPages: number;
  /** Máximo de páginas escaneadas (OCR) por lote, medido em 4 GiB. */
  scannedPagesPerBatch: number;
  /** Abaixo disso a página é tratada como escaneada (precisa de OCR). */
  nativeTextThreshold?: number;
};

/** Área de uma página A4 em pontos²; páginas maiores pesam proporcionalmente mais no OCR. */
const A4_AREA = 595 * 842;
/** Teto do fator de área: evita que um pôster isolado vire um lote vazio de peso infinito. */
const MAX_AREA_FACTOR = 4;

/**
 * Plano determinístico de lotes a partir da inspeção leve: o mesmo PDF gera sempre os mesmos intervalos,
 * então reenvio ou reenfileiramento reencontram as mesmas chaves de lote.
 * Cada página pesa 1 (texto nativo) ou maxPages/scannedPagesPerBatch (OCR), multiplicado pela área relativa ao A4.
 * O lote fecha quando o próximo peso passaria de maxPages; uma página sozinha sempre forma um lote.
 */
export function planKnowledgeBatches(pages: KnowledgeInspectPage[], options: KnowledgeBatchPlanOptions): PlannedBatch[] {
  const { maxPages, scannedPagesPerBatch } = options;
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 20) throw new Error('maxPages deve estar entre 1 e 20.');
  if (!Number.isInteger(scannedPagesPerBatch) || scannedPagesPerBatch < 1) throw new Error('scannedPagesPerBatch deve ser positivo.');
  if (!pages.length) throw new Error('Inspeção sem páginas.');
  const threshold = options.nativeTextThreshold ?? 20;
  const scannedWeight = maxPages / Math.min(scannedPagesPerBatch, maxPages);
  const batches: PlannedBatch[] = [];
  let start = 1;
  let weight = 0;
  pages.forEach((page, index) => {
    const pageNumber = index + 1;
    if (page.pageNumber !== pageNumber) throw new Error('Páginas da inspeção fora de ordem.');
    const area = Math.min(MAX_AREA_FACTOR, Math.max(1, (page.widthPoints * page.heightPoints) / A4_AREA));
    const pageWeight = (page.nativeCharacterCount < threshold ? scannedWeight : 1) * area;
    const size = pageNumber - start;
    if (size > 0 && (weight + pageWeight > maxPages + 1e-9 || size >= maxPages)) {
      batches.push({ pageStart: start, pageEnd: pageNumber - 1 });
      start = pageNumber;
      weight = 0;
    }
    weight += pageWeight;
  });
  batches.push({ pageStart: start, pageEnd: pages.length });
  return batches;
}
