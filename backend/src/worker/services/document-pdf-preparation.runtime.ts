import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { supabaseAdmin } from '../../lib/supabase.js';
import { DOCUMENT_BUCKET } from '../../repositories/document.repository.js';
import { createGcsDocumentOriginalStorage, type DocumentOriginalStorage } from '../../modules/documents/large-upload/original-storage.js';
import { isStorageObjectConflict } from './storage-conflict.js';
import { DocumentPdfPreparationService } from './document-pdf-preparation.service.js';

/** O Supabase responde 400 com statusCode "404" para objeto inexistente; o download pode trazer só a resposta HTTP. */
export function isMissingObject(error: unknown): boolean {
  const item = error as { status?: unknown; statusCode?: unknown; message?: unknown; originalError?: { status?: unknown } } | null;
  if (!item) return false;
  return [item.status, item.statusCode, item.originalError?.status].some((value) => String(value) === '404' || String(value) === '400')
    || (typeof item.message === 'string' && /not.?found/i.test(item.message));
}

/** Liga a preparação do PDF ao Supabase (cópia de leitura), ao GCS (original) e ao banco. Nada é criado antes do primeiro uso. */
export function createDocumentPdfPreparationService() {
  let originals: DocumentOriginalStorage | undefined;
  return new DocumentPdfPreparationService({
    originals: () => (originals ??= createGcsDocumentOriginalStorage(process.env)),
    readingStore: {
      async download(path) {
        const { data, error } = await supabaseAdmin.storage.from(DOCUMENT_BUCKET).download(path);
        if (data && !error) return new Uint8Array(await data.arrayBuffer());
        if (isMissingObject(error)) return null;
        throw new Error('Não foi possível consultar o PDF convertido no armazenamento.');
      },
      async upload(path, contents) {
        const { error } = await supabaseAdmin.storage.from(DOCUMENT_BUCKET).upload(path, contents, { contentType: 'application/pdf', upsert: false });
        if (!error) return true;
        if (isStorageObjectConflict(error)) return false;
        throw new Error(`Não foi possível guardar o PDF convertido: ${error.message}`);
      },
    },
    async scheduleReadingCopy(documentId) {
      if (!env.DOCUMENT_READING_COPY_ENABLED) return;
      const { resolveTaskQueueDriver } = await import('../../core/tasks/task-queue.js');
      const [{ getTaskQueue }, { enqueueDocumentReadingCopy }] = await Promise.all([import('../../core/tasks/index.js'), import('../../core/tasks/producer.js')]);
      if (resolveTaskQueueDriver('document-reading-copy') === 'cloudtasks') await enqueueDocumentReadingCopy(getTaskQueue(), documentId);
    },
    references: {
      async setPdfOriginal(documentId, original, converted) {
        await prisma.$transaction([
          prisma.documentOriginalObject.upsert({ where: { documentId }, create: { documentId, ...original }, update: { ...original, crc32c: null } }),
          ...(converted ? [prisma.monitorDocument.update({ where: { id: documentId }, data: { mimeType: 'application/pdf' } })] : []),
        ]);
      },
    },
  });
}
