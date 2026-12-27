import type { UploadDocumentInput } from '../models/document.model.js';
import '../core/tasks/register-queues.js';
import { getTaskQueue } from '../core/tasks/index.js';
import { enqueueDocument } from '../core/tasks/producer.js';
import { DocumentRepository } from '../repositories/document.repository.js';
import { AppError } from '../core/errors/app-error.js';
import { env } from '../config/env.js';
import { ensureDocumentProcessingJobs, findDocumentProcessingStatus } from '../repositories/document-processing-job.repository.js';

export class DocumentService {
  constructor(
    private readonly repository: DocumentRepository,
    private readonly originals?: { bucket: string; deleteGeneration(key: string, generation: string): Promise<void> },
  ) {}

  async upload(
    userId: string,
    monitorId: string,
    input: UploadDocumentInput,
    file: { buffer: Buffer; originalName: string; mimeType: string; sizeBytes: number },
  ) {
    const document = await this.repository.save(userId, monitorId, input, file);
    if (document.kind === 'SCOPE_NOT_FOUND') return document;

    try {
      await enqueueDocument(getTaskQueue(), document.document.id);
    } catch (error) {
      throw new DocumentQueueError(error instanceof Error ? error.message : 'Falha ao publicar job no Redis.');
    }

    console.log('Documento salvo e colocado na fila', {
      event: 'monitor.document_service_completed',
      documentId: document.document.id,
      status: document.document.status,
    });
    return document;
  }

  async findProcessingStatus(userId: string, monitorId: string, documentId: string) {
    return findDocumentProcessingStatus(userId, monitorId, documentId);
  }

  async remove(userId: string, monitorId: string, documentId: string) {
    const result = await this.repository.deleteOwned(userId, monitorId, documentId);
    if (result.kind !== 'DELETED') return result;
    // O material já saiu do banco e do chat; limpeza dos arquivos é melhor esforço.
    const cleanups = [
      this.repository.removeStoredFiles(result.storagePath, result.artifactPaths),
      ...(result.original && this.originals?.bucket === result.original.bucket
        ? [this.originals.deleteGeneration(result.original.objectKey, result.original.generation)] : []),
    ];
    for (const outcome of await Promise.allSettled(cleanups)) {
      if (outcome.status === 'rejected') console.warn('Arquivo de material excluído não pôde ser removido', { event: 'document.delete_cleanup_failed', documentId, errorType: outcome.reason instanceof Error ? outcome.reason.name : 'UnknownError' });
    }
    console.info('Material excluído pelo professor', { event: 'document.deleted', documentId, monitorId });
    return { kind: 'DELETED' as const };
  }

  async reprocess(userId: string, monitorId: string, documentId: string, limit = env.DOCUMENT_REPROCESS_LIMIT) {
    const claim = await this.repository.prepareForReprocessing(userId, monitorId, documentId, limit);
    if (claim.kind !== 'OK') return claim;

    const generation = `reprocess-${Date.now()}`;
    const jobId = `${claim.id}:process:${generation}`;
    try {
      await ensureDocumentProcessingJobs(claim.id); // antes de qualquer tarefa: falha aqui nunca criou nada
    } catch (error) {
      await this.repository.revertReprocessingClaim(claim.id);
      throw error;
    }
    try {
      await enqueueDocument(getTaskQueue(), claim.id, generation);
    } catch (error) {
      if (isProvenEnqueueFailure(error)) await this.repository.revertReprocessingClaim(claim.id);
      else console.warn('Falha ambígua ao enfileirar reprocesso; tentativa mantida e documento em QUEUED', { event: 'document.reprocess_enqueue_ambiguous', documentId: claim.id, errorType: error instanceof Error ? error.name : 'UnknownError' });
      throw new AppError({ code: 'REPROCESS_ENQUEUE_FAILED', statusCode: 503, publicMessage: 'Não foi possível iniciar o reprocessamento agora. Tente novamente em instantes.', cause: error });
    }
    return { kind: 'OK' as const, id: claim.id, processingVersion: claim.processingVersion, jobId, status: 'QUEUED' as const, reprocessCount: claim.reprocessCount, reprocessLimit: claim.reprocessLimit };
  }
}

/**
 * Rejeições em que o servidor da fila recusou a requisição (a tarefa NÃO foi criada): gRPC INVALID_ARGUMENT(3), NOT_FOUND(5),
 * PERMISSION_DENIED(7), FAILED_PRECONDITION(9), UNAUTHENTICATED(16) e erros de configuração local. Timeout/UNAVAILABLE/desconhecido = ambíguo.
 */
export function isProvenEnqueueFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number') return [3, 5, 7, 9, 16].includes(code);
  return error instanceof Error && /obrigatório para TASK_QUEUE_DRIVER|TASK_QUEUE_DRIVER_.* inválido|Fila BullMQ não registrada/.test(error.message);
}

export class DocumentQueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentQueueError';
  }
}
