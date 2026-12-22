import { DOCUMENT_BUCKET } from '../../../repositories/document.repository.js';
import { prisma } from '../../../lib/prisma.js';
import { supabaseAdmin } from '../../../lib/supabase.js';
import { createGcsDocumentOriginalStorage } from './original-storage.js';
import { ReadingCopyService } from './reading-copy.service.js';
import { PermanentTaskError, type TaskHandler } from '../../../core/tasks/task-queue.js';

/** Liga o serviço ao Prisma, ao Supabase (bucket de leitura) e ao GCS (original). Carregado só na primeira entrega. */
export function createDocumentReadingCopyHandler(): TaskHandler<'document-reading-copy'> {
  const service = new ReadingCopyService({
    storage: createGcsDocumentOriginalStorage(process.env),
    store: {
      async exists(path) { const { data, error } = await supabaseAdmin.storage.from(DOCUMENT_BUCKET).info(path); return !error && Boolean(data); },
      async upload(path, contents, contentType) {
        const { error } = await supabaseAdmin.storage.from(DOCUMENT_BUCKET).upload(path, contents, { contentType, upsert: false });
        if (error && !/already exists|Duplicate/i.test(error.message)) throw new Error('READING_COPY_UPLOAD_FAILED');
      },
    },
    async findDocument(documentId) {
      const row = await prisma.monitorDocument.findUnique({ where: { id: documentId }, select: { id: true, storagePath: true, originalObject: true } });
      if (!row) return null;
      const original = row.originalObject;
      return { id: row.id, storagePath: row.storagePath, original: original ? { bucket: original.bucket, objectKey: original.objectKey, generation: original.generation.toString(), sizeBytes: Number(original.sizeBytes) } : null };
    },
    onEvent: (event, fields) => console.info(event, fields),
  });
  return async (payload) => {
    if (!payload?.documentId) throw new PermanentTaskError('documentId obrigatório');
    return service.createForDocument(payload.documentId);
  };
}
