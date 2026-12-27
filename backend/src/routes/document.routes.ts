import type { FastifyInstance } from 'fastify';
import { DocumentController } from '../controllers/document.controller.js';
import { authMiddleware } from '../middleware/auth.middleware.js';
import { DOCUMENT_BUCKET, DocumentRepository } from '../repositories/document.repository.js';
import '../core/tasks/register-queues.js';
import { env } from '../config/env.js';
import { supabaseAdmin } from '../lib/supabase.js';
import { getTaskQueue, resolveTaskQueueDriver } from '../core/tasks/index.js';
import { enqueueDocument, enqueueDocumentReadingCopy } from '../core/tasks/producer.js';
import { DirectUploadService } from '../modules/documents/direct-upload.service.js';
import { resolveDirectUploadTicketSecret } from '../config/direct-upload-ticket-secret.js';
import { resolveLargeUploadConfig } from '../config/document-upload-limits.js';
import { createGcsDocumentOriginalStorage } from '../modules/documents/large-upload/original-storage.js';
import { DocumentService } from '../services/document.service.js';

export async function documentRoutes(app: FastifyInstance) {
  const repository = new DocumentRepository();
  const largeConfig = resolveLargeUploadConfig(process.env);
  const large = largeConfig.enabled ? { config: largeConfig, storage: createGcsDocumentOriginalStorage(process.env) } : undefined;
  const directUpload = new DirectUploadService({
    secret: resolveDirectUploadTicketSecret(env),
    repository: { findScope: (userId, monitorId, subjectId, topicId) => repository.findDirectUploadScope(userId, monitorId, subjectId, topicId), createFromStoredObject: (input) => repository.createFromStoredObject(input), findById: (documentId) => repository.findById(documentId) },
    storage: {
      async createSignedUploadUrl(path) { const { data, error } = await supabaseAdmin.storage.from(DOCUMENT_BUCKET).createSignedUploadUrl(path); if (error || !data) throw new Error(error?.message ?? 'SIGNED_UPLOAD_URL_FAILED'); return { signedUrl: data.signedUrl, token: data.token }; },
      async getObject(path) { const { data, error } = await supabaseAdmin.storage.from(DOCUMENT_BUCKET).info(path); if (error || !data || typeof data.size !== 'number') return null; return { size: data.size, contentType: data.contentType ?? null }; },
      async remove(path) { await supabaseAdmin.storage.from(DOCUMENT_BUCKET).remove([path]); },
    },
    enqueue: (documentId) => enqueueDocument(getTaskQueue(), documentId),
    ...(large ? { large } : {}),
    // Só com a flag da cópia e a fila no driver cloudtasks; em bullmq (dev) o livro grande usa o original.
    ...(large && env.DOCUMENT_READING_COPY_ENABLED && resolveTaskQueueDriver('document-reading-copy') === 'cloudtasks' ? { scheduleReadingCopy: (documentId: string) => enqueueDocumentReadingCopy(getTaskQueue(), documentId) } : {}),
    onEvent: (event, fields) => console.info(event, fields),
  });
  const controller = new DocumentController(new DocumentService(repository, large?.storage), undefined, directUpload);

  app.post<{ Params: { monitorId: string } }>('/:monitorId/documents/upload-url', {
    onRequest: authMiddleware,
    config: { rateLimit: { max: 60, timeWindow: '15 minutes' } },
  }, controller.createDirectUpload.bind(controller));

  app.post<{ Params: { monitorId: string } }>('/:monitorId/documents/confirm', {
    onRequest: authMiddleware,
    config: { rateLimit: { max: 60, timeWindow: '15 minutes' } },
  }, controller.confirmDirectUpload.bind(controller));

  app.post<{ Params: { monitorId: string } }>('/:monitorId/documents', {
    onRequest: authMiddleware,
    config: { rateLimit: { max: 30, timeWindow: '15 minutes' } },
  }, controller.upload.bind(controller));

  app.get<{ Params: { monitorId: string; documentId: string } }>(
    '/:monitorId/documents/:documentId/processing',
    { onRequest: authMiddleware },
    controller.processingStatus.bind(controller),
  );

  app.post<{ Params: { monitorId: string; documentId: string } }>(
    '/:monitorId/documents/:documentId/reprocess',
    { onRequest: authMiddleware },
    controller.reprocess.bind(controller),
  );

  app.delete<{ Params: { monitorId: string; documentId: string } }>(
    '/:monitorId/documents/:documentId',
    { onRequest: authMiddleware, config: { rateLimit: { max: 60, timeWindow: '15 minutes' } } },
    controller.remove.bind(controller),
  );
}
