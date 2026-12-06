import type { UploadDocumentInput } from '../models/document.model.js';
import '../core/tasks/register-queues.js';
import { getTaskQueue } from '../core/tasks/index.js';
import { enqueueDocument } from '../core/tasks/producer.js';
import { DocumentRepository } from '../repositories/document.repository.js';
import { env } from '../config/env.js';
import { ensureDocumentProcessingJobs, findDocumentProcessingStatus } from '../repositories/document-processing-job.repository.js';

export class DocumentService {
  constructor(private readonly repository: DocumentRepository) {}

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

  async reprocess(userId: string, monitorId: string, documentId: string, limit = env.DOCUMENT_REPROCESS_LIMIT) {
    const claim = await this.repository.prepareForReprocessing(userId, monitorId, documentId, limit);
    if (claim.kind !== 'OK') return claim;

    const generation = `reprocess-${Date.now()}`;
    const jobId = `${claim.id}:process:${generation}`;
    try {
      await ensureDocumentProcessingJobs(claim.id);
      await enqueueDocument(getTaskQueue(), claim.id, generation);
    } catch (error) {
      await this.repository.revertReprocessingClaim(claim.id);
      throw error;
    }
    return { kind: 'OK' as const, id: claim.id, processingVersion: claim.processingVersion, jobId, status: 'QUEUED' as const, reprocessCount: claim.reprocessCount, reprocessLimit: claim.reprocessLimit };
  }
}

export class DocumentQueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentQueueError';
  }
}
