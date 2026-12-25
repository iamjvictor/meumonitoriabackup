import { LARGE_UPLOAD_ORIGINALS_PREFIX } from '../../../config/document-upload-limits.js';
import type { DocumentOriginalStorage } from './original-storage.js';

export type CleanupReport = { scanned: number; referenced: number; tooRecent: number; orphaned: number; deleted: number; failed: number; dryRun: boolean; orphanBytes: number };

export interface OriginalReferenceChecker {
  /** Subconjunto de `objectKeys` que algum documento ainda referencia (tabela document_original_objects). */
  findReferenced(bucket: string, objectKeys: string[]): Promise<Set<string>>;
}

/**
 * Remove originais sem documento: envios nunca confirmados (aba fechada depois do último byte, ticket expirado) e originais de documentos excluídos (a linha de referência some em cascata, o objeto fica).
 * Sessões incompletas não deixam objeto nenhum no GCS e expiram sozinhas em 7 dias; aqui só entram objetos
 * COMPLETOS sem documento. A carência precisa ser maior que a validade do ticket, para nunca apagar um envio
 * que ainda pode ser confirmado. Padrão: simulação (dryRun=true).
 */
export async function cleanupUnconfirmedOriginals(input: {
  storage: DocumentOriginalStorage;
  references: OriginalReferenceChecker;
  ticketTtlMs: number;
  graceMs?: number;
  now?: () => Date;
  dryRun?: boolean;
  batchSize?: number;
  maxDeletes?: number;
}): Promise<CleanupReport> {
  const now = (input.now ?? (() => new Date()))().getTime();
  const graceMs = input.graceMs ?? input.ticketTtlMs + 24 * 60 * 60_000;
  if (graceMs <= input.ticketTtlMs) throw new Error('CLEANUP_GRACE_MUST_EXCEED_TICKET_TTL');
  const dryRun = input.dryRun ?? true;
  const batchSize = input.batchSize ?? 100;
  const maxDeletes = input.maxDeletes ?? 500;
  const report: CleanupReport = { scanned: 0, referenced: 0, tooRecent: 0, orphaned: 0, deleted: 0, failed: 0, dryRun, orphanBytes: 0 };

  let batch: Array<{ key: string; generation: string; sizeBytes: number; createdAt: Date | null }> = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const referenced = await input.references.findReferenced(input.storage.bucket, batch.map((item) => item.key));
    for (const item of batch) {
      if (referenced.has(item.key)) { report.referenced++; continue; }
      report.orphaned++; report.orphanBytes += item.sizeBytes;
      if (dryRun || report.deleted >= maxDeletes) continue;
      try { await input.storage.deleteGeneration(item.key, item.generation); report.deleted++; } catch { report.failed++; }
    }
    batch = [];
  };
  for await (const item of input.storage.list(LARGE_UPLOAD_ORIGINALS_PREFIX)) {
    report.scanned++;
    // Sem data de criação confiável o objeto é tratado como recente: na dúvida, não apaga.
    if (!item.createdAt || now - item.createdAt.getTime() < graceMs) { report.tooRecent++; continue; }
    batch.push(item);
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  return report;
}
