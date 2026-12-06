/**
 * Adendo R-A — reconciliador de documentos presos em QUEUED/PROCESSING.
 *
 * Um documento é considerado abandonado quando nenhuma atividade ocorre dentro de `staleMs`:
 * última atividade = maior entre monitor_documents.updated_at, processing_token_at e updated_at dos seus
 * document_processing_jobs. Isso cobre: última tentativa abortada/FenceLost, Cloud Tasks que esgotou
 * tentativas sem a rota processar (401/403/503/API fora) e job do parser que morreu sem atualizar o documento.
 *
 * Fencing: documentos com dono ativo (processing_token com atividade recente) não são tocados, porque o próprio
 * critério de atividade inclui processing_token_at e os jobs que o dono atualiza. A atualização é um único
 * UPDATE ... WHERE status IN (...) AND <inativo> RETURNING, então executar 2x tem efeito único.
 */
import type { PrismaClient } from '@prisma/client';
import { retryWindowSeconds, TASK_QUEUE_RETRY_POLICY } from './task-queue.js';

export const RECONCILED_DOCUMENT_ERROR = 'O processamento deste material não foi concluído a tempo. Envie o arquivo novamente ou tente reprocessar.';
export const RECONCILED_JOB_ERROR = 'RECONCILED_STALE_PROCESSING';

/**
 * Padrão: 5 tentativas × (timeout do parser 30 min + backoff máximo 5 min) + margem = 3 h.
 * Configurável por DOCUMENT_RECONCILE_STALE_MINUTES.
 */
export const DEFAULT_DOCUMENT_STALE_MINUTES = 180;

/** Piso: janela de retentativa da fila (política única) + cada tentativa podendo durar o prazo máximo de despacho do Cloud Tasks (30 min). */
export function minimumDocumentStaleMinutes(): number {
  const attempts = TASK_QUEUE_RETRY_POLICY['monitor-documents'].maxAttempts;
  return Math.ceil((retryWindowSeconds('monitor-documents') + attempts * CLOUD_TASKS_MAX_DISPATCH_DEADLINE_SECONDS) / 60);
}
export const CLOUD_TASKS_MAX_DISPATCH_DEADLINE_SECONDS = 30 * 60;

export function documentStaleMsFromEnv(source: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(source.DOCUMENT_RECONCILE_STALE_MINUTES ?? DEFAULT_DOCUMENT_STALE_MINUTES);
  const floor = minimumDocumentStaleMinutes();
  if (!Number.isFinite(raw) || raw < floor) throw new Error(`DOCUMENT_RECONCILE_STALE_MINUTES deve ser um número >= ${floor}`);
  return Math.round(raw * 60_000);
}

export type ReconcileResult = { documents: string[]; jobs: number };

type Db = Pick<PrismaClient, '$transaction'> & { $queryRawUnsafe: PrismaClient['$queryRawUnsafe'] };

export async function reconcileStaleDocuments(db: Db, options: { staleMs: number; limit?: number; /** Restringe a estes documentos (operação pontual/testes). */ documentIds?: string[] }): Promise<ReconcileResult> {
  const staleSeconds = Math.max(1, Math.round(options.staleMs / 1000));
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
  return db.$transaction(async (tx) => {
    const txRaw = tx as unknown as Pick<Db, '$queryRawUnsafe'>;
    const documents = await txRaw.$queryRawUnsafe<{ id: string }[]>(`
      WITH candidates AS (
        SELECT d.id
        FROM monitor_documents d
        WHERE d.status::text IN ('QUEUED', 'PROCESSING')
          AND ($4::text[] IS NULL OR d.id::text = ANY($4::text[]))
          AND d.updated_at < now() - make_interval(secs => $1::double precision)
          AND (d.processing_token_at IS NULL OR d.processing_token_at < now() - make_interval(secs => $1::double precision))
          AND NOT EXISTS (
            SELECT 1 FROM document_processing_jobs j
            WHERE j.document_id = d.id AND j.updated_at >= now() - make_interval(secs => $1::double precision)
          )
        ORDER BY d.updated_at
        LIMIT $2
        FOR UPDATE OF d SKIP LOCKED
      )
      UPDATE monitor_documents d
      SET status = 'FAILED', error_message = $3, processing_token = NULL, processing_token_at = NULL, updated_at = now()
      FROM candidates c
      WHERE d.id = c.id AND d.status::text IN ('QUEUED', 'PROCESSING')
      RETURNING d.id::text AS id`, staleSeconds, limit, RECONCILED_DOCUMENT_ERROR, options.documentIds ?? null);
    let jobs = 0;
    if (documents.length > 0) {
      const rows = await txRaw.$queryRawUnsafe<{ id: string }[]>(`
        UPDATE document_processing_jobs
        SET status = 'FAILED', error_message = $2, finished_at = now(), updated_at = now()
        WHERE document_id::text = ANY($1::text[]) AND status::text IN ('QUEUED', 'PROCESSING')
        RETURNING id::text AS id`, documents.map((d) => d.id), RECONCILED_JOB_ERROR);
      jobs = rows.length;
    }
    return { documents: documents.map((d) => d.id), jobs };
  });
}
