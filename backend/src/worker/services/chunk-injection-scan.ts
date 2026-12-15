import { detectInjection } from '../../modules/chat/guardrails/input-guard.js';

export type ChunkInjectionFlag = { injectionSuspicious: boolean; injectionRule: string | null };

/** Varredura léxica de um trecho (uma vez, na ingestão). Nunca bloqueia o upload. */
export function scanChunkInjection(content: string): ChunkInjectionFlag {
  const verdict = detectInjection(content);
  return { injectionSuspicious: verdict.blocked, injectionRule: verdict.blocked ? verdict.rule : null };
}

/** Acrescenta a flag a cada linha e loga só contagens (sem texto) por documento. */
export function withInjectionScan<T extends { content: string }>(documentId: string, rows: T[]): Array<T & ChunkInjectionFlag> {
  const flagged = rows.map((row) => ({ ...row, ...scanChunkInjection(row.content) }));
  const suspicious = flagged.filter((row) => row.injectionSuspicious).length;
  console.log(JSON.stringify({ event: 'document.injection_scan', metric: 'document_chunks_suspicious', documentId, suspicious, total: flagged.length }));
  return flagged;
}
