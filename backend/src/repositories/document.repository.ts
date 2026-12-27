import { randomUUID } from 'node:crypto';
import { createOrExisting } from '../modules/documents/create-or-existing.js';
import { prisma } from '../lib/prisma.js';
import { supabaseAdmin } from '../lib/supabase.js';
import type { UploadDocumentInput } from '../models/document.model.js';
import { documentTagToDatabase } from '../models/document.model.js';
import type { DocumentOriginalRef } from '../modules/documents/direct-upload.service.js';
import { DOCUMENT_PROCESSING_VERSION, ensureDocumentProcessingJobs } from './document-processing-job.repository.js';
import { compressPdfForStorage, STORAGE_FILE_LIMIT_BYTES } from '../services/pdf-compression.service.js';

export const DOCUMENT_BUCKET = 'monitor-documents';
const BUCKET = DOCUMENT_BUCKET;
const ARTIFACT_BUCKET = 'document-parser-artifacts';

export class DocumentRepository {
  async save(
    userId: string,
    monitorId: string,
    input: UploadDocumentInput,
    file: { buffer: Buffer; originalName: string; mimeType: string; sizeBytes: number },
  ) {
    console.log('Repository validando escopo do documento', {
      event: 'monitor.document_scope_validation_started',
      userId,
      monitorId,
      subjectId: input.subjectId,
      topicId: input.topicId,
    });

    const scope = await prisma.monitor.findFirst({
      where: {
        id: monitorId,
        teacher: { userId },
        subjects: {
          some: {
            id: input.subjectId,
            ...(input.topicId ? { topics: { some: { id: input.topicId } } } : {}),
          },
        },
      },
      select: { id: true, teacherId: true },
    });

    if (!scope) return { kind: 'SCOPE_NOT_FOUND' as const };

    const topicIds = input.topicId ? [input.topicId] : [];

    console.log('Escopo do documento validado', {
      event: 'monitor.document_scope_validation_completed',
      monitorId,
      subjectId: input.subjectId,
      topicId: input.topicId,
      teacherId: scope.teacherId,
    });

    const documentId = randomUUID();
    const safeName = file.originalName
      .normalize('NFKD')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '.')
      .slice(0, 180);
    const scopeFolder = input.topicId ?? 'whole-subject';
    const storagePath = `${scope.teacherId}/${monitorId}/${input.subjectId}/${scopeFolder}/${documentId}-${safeName || 'document'}`;

    const preparedFile = await compressPdfForStorage({
      buffer: file.buffer,
      originalName: file.originalName,
      mimeType: file.mimeType,
      diagnosticFileName: `${documentId}-${safeName || 'document'}`,
    });

    console.log('Iniciando upload do documento no Storage', {
      event: 'monitor.document_storage_upload_started',
      bucket: BUCKET,
      storagePath,
      originalSizeBytes: preparedFile.originalSizeBytes,
      sizeBytes: preparedFile.finalSizeBytes,
      compressed: preparedFile.compressed,
      compressionProfile: preparedFile.profile,
      localDiagnosticPath: preparedFile.localDiagnosticPath,
      storageLimitBytes: STORAGE_FILE_LIMIT_BYTES,
      mimeType: file.mimeType,
    });

    const { error: uploadError } = await supabaseAdmin.storage.from(BUCKET).upload(storagePath, preparedFile.buffer, {
      contentType: file.mimeType,
      cacheControl: '3600',
      upsert: false,
    });

    if (uploadError) throw new DocumentRepositoryError(uploadError.message);

    console.log('Documento salvo no Storage', {
      event: 'monitor.document_storage_upload_completed',
      bucket: BUCKET,
      storagePath,
      originalSizeBytes: preparedFile.originalSizeBytes,
      sizeBytes: preparedFile.finalSizeBytes,
      compressed: preparedFile.compressed,
      compressionProfile: preparedFile.profile,
      localDiagnosticPath: preparedFile.localDiagnosticPath,
    });

    try {
      const document = await prisma.monitorDocument.create({
        data: {
          id: documentId,
          teacherId: scope.teacherId,
          monitorId,
          subjectId: input.subjectId,
          topicId: input.topicId || null,
          tag: documentTagToDatabase[input.tag],
          originalName: file.originalName,
          storagePath,
          mimeType: file.mimeType,
          sizeBytes: preparedFile.finalSizeBytes,
          status: 'QUEUED',
          processingVersion: DOCUMENT_PROCESSING_VERSION,
          ...(topicIds.length > 0 ? {
            topicLinks: { create: topicIds.map((topicId) => ({ topicId })) },
          } : {}),
        },
      });

      console.log('Registro do documento criado no banco', {
        event: 'monitor.document_database_record_created',
        documentId: document.id,
        monitorId: document.monitorId,
        subjectId: document.subjectId,
        topicId: document.topicId,
        tag: document.tag,
        status: document.status,
      });

      return { kind: 'CREATED' as const, document };
    } catch (error) {
      await supabaseAdmin.storage.from(BUCKET).remove([storagePath]);
      throw error;
    }
  }

  async findDirectUploadScope(userId: string, monitorId: string, subjectId: string, topicId?: string) {
    return prisma.monitor.findFirst({
      where: { id: monitorId, teacher: { userId }, subjects: { some: { id: subjectId, ...(topicId ? { topics: { some: { id: topicId } } } : {}) } } },
      select: { teacherId: true },
    });
  }

  /** Registra no banco um documento cujo arquivo já está no Storage (upload direto). Idempotente por documentId. */
  async findById(documentId: string) {
    return prisma.monitorDocument.findUnique({ where: { id: documentId } });
  }

  async createFromStoredObject(input: { documentId: string; teacherId: string; monitorId: string; subjectId: string; topicId: string | null; tag: UploadDocumentInput['tag']; originalName: string; storagePath: string; mimeType: string; sizeBytes: number; original?: DocumentOriginalRef }) {
    const find = () => prisma.monitorDocument.findUnique({ where: { id: input.documentId } });
    const existing = await find();
    if (existing) return existing;
    return createOrExisting(() => prisma.monitorDocument.create({
      data: {
        id: input.documentId, teacherId: input.teacherId, monitorId: input.monitorId, subjectId: input.subjectId, topicId: input.topicId,
        tag: documentTagToDatabase[input.tag], originalName: input.originalName, storagePath: input.storagePath, mimeType: input.mimeType,
        sizeBytes: input.sizeBytes, status: 'QUEUED', processingVersion: DOCUMENT_PROCESSING_VERSION,
        ...(input.topicId ? { topicLinks: { create: [{ topicId: input.topicId }] } } : {}),
        // Mesma transação (create aninhado): documento e referência do original nascem juntos, antes de enfileirar.
        ...(input.original ? { originalObject: { create: {
          provider: input.original.provider, bucket: input.original.bucket, objectKey: input.original.objectKey,
          generation: BigInt(input.original.generation), sizeBytes: BigInt(input.original.sizeBytes), sha256: input.original.sha256, crc32c: input.original.crc32c ?? null,
        } } } : {}),
      },
    }), find);
  }

  /** Subconjunto das chaves que ainda têm linha em document_original_objects (usado pela limpeza de originais sem documento). */
  async findReferencedOriginals(bucket: string, objectKeys: string[]) {
    if (objectKeys.length === 0) return new Set<string>();
    const rows = await prisma.documentOriginalObject.findMany({ where: { bucket, objectKey: { in: objectKeys } }, select: { objectKey: true } });
    return new Set(rows.map((row) => row.objectKey));
  }

  /**
   * Reprocesso manual: UMA instrução atômica verifica dono, status ativo e limite, e incrementa reprocess_count.
   * Cliques simultâneos: só um UPDATE casa (o status vira QUEUED), nunca ultrapassa o limite nem gera 2 processamentos ativos.
   */
  async prepareForReprocessing(userId: string, monitorId: string, documentId: string, limit: number) {
    const claimed = await prisma.$queryRaw<Array<{ id: string; reprocess_count: number }>>`
      UPDATE monitor_documents d
      SET status = 'QUEUED'::"DocumentStatus", error_message = NULL, processing_version = ${DOCUMENT_PROCESSING_VERSION},
          reprocess_count = d.reprocess_count + 1, updated_at = now()
      FROM monitors m JOIN teachers t ON t.id = m.teacher_id
      WHERE d.id = ${documentId}::uuid AND d.monitor_id = ${monitorId}::uuid AND m.id = d.monitor_id AND t.user_id = ${userId}::uuid
        AND d.status NOT IN ('QUEUED'::"DocumentStatus", 'PROCESSING'::"DocumentStatus")
        AND d.reprocess_count < ${limit}
      RETURNING d.id, d.reprocess_count`;
    if (claimed.length === 1) {
      return { kind: 'OK' as const, id: claimed[0]!.id, processingVersion: DOCUMENT_PROCESSING_VERSION, reprocessCount: Number(claimed[0]!.reprocess_count), reprocessLimit: limit };
    }
    const current = await prisma.$queryRaw<Array<{ status: string; reprocess_count: number }>>`
      SELECT d.status::text AS status, d.reprocess_count
      FROM monitor_documents d JOIN monitors m ON m.id = d.monitor_id JOIN teachers t ON t.id = m.teacher_id
      WHERE d.id = ${documentId}::uuid AND d.monitor_id = ${monitorId}::uuid AND t.user_id = ${userId}::uuid`;
    const row = current[0];
    if (!row) return { kind: 'NOT_FOUND' as const };
    if (row.status === 'QUEUED' || row.status === 'PROCESSING') return { kind: 'ALREADY_ACTIVE' as const };
    return { kind: 'LIMIT_REACHED' as const, reprocessCount: Number(row.reprocess_count), reprocessLimit: limit };
  }

  /**
   * Exclui o material e tudo o que veio dele (trechos, figuras, leitura). Questões e flashcards já criados continuam;
   * se alguma questão usa figura deste arquivo, a exclusão é recusada para não deixar a questão sem imagem.
   * Em processamento também pode: a linha some, o worker perde o fence e a próxima entrega ignora o documento inexistente.
   */
  async deleteOwned(userId: string, monitorId: string, documentId: string) {
    return prisma.$transaction(async (tx) => {
      const owned = await tx.$queryRaw<Array<{ id: string; storage_path: string; tag: string; source_video_id: string | null }>>`
        SELECT d.id, d.storage_path, d.tag::text AS tag, d.source_video_id
        FROM monitor_documents d JOIN monitors m ON m.id = d.monitor_id JOIN teachers t ON t.id = m.teacher_id
        WHERE d.id = ${documentId}::uuid AND d.monitor_id = ${monitorId}::uuid AND t.user_id = ${userId}::uuid
        FOR UPDATE OF d`;
      const row = owned[0];
      if (!row) return { kind: 'NOT_FOUND' as const };
      if (row.source_video_id || row.tag === 'VIDEO_TRANSCRIPT') return { kind: 'MANAGED_BY_COURSE' as const };
      const questionsWithImages = await tx.question.count({
        where: { status: { not: 'REJECTED' }, visualAssets: { some: { visualAsset: { documentId } } } },
      });
      if (questionsWithImages > 0) return { kind: 'IN_USE_BY_QUESTIONS' as const, questionsWithImages };

      const [original, assets, batches] = await Promise.all([
        tx.documentOriginalObject.findUnique({ where: { documentId }, select: { bucket: true, objectKey: true, generation: true } }),
        tx.documentVisualAsset.findMany({ where: { documentId }, select: { storagePath: true } }),
        tx.knowledgeProcessingBatch.findMany({ where: { documentId, artifactPath: { not: null } }, select: { artifactPath: true } }),
      ]);
      // Estas referências são RESTRICT/NO ACTION e impediriam o cascade: saem antes, na mesma transação.
      await tx.monitorDocument.update({ where: { id: documentId }, data: { activeGenerationId: null } });
      await tx.documentChunk.deleteMany({ where: { documentId } });
      await tx.documentVisualAsset.deleteMany({ where: { documentId } });
      await tx.knowledgeProcessingBatch.deleteMany({ where: { documentId } });
      await tx.monitorDocument.delete({ where: { id: documentId } });
      return {
        kind: 'DELETED' as const,
        storagePath: row.storage_path,
        original: original ? { bucket: original.bucket, objectKey: original.objectKey, generation: original.generation.toString() } : null,
        artifactPaths: [...assets.map(({ storagePath }) => storagePath), ...batches.map(({ artifactPath }) => artifactPath!)],
      };
    }, { timeout: 60_000, maxWait: 10_000 });
  }

  /** Arquivos do material já excluído do banco. Falha aqui não desfaz a exclusão: só sobra arquivo privado, registrado no log. */
  async removeStoredFiles(storagePath: string, artifactPaths: string[]) {
    const removals: Array<[string, string[]]> = [[BUCKET, [storagePath]]];
    for (let start = 0; start < artifactPaths.length; start += 500) removals.push([ARTIFACT_BUCKET, artifactPaths.slice(start, start + 500)]);
    for (const [bucket, paths] of removals) {
      const { error } = await supabaseAdmin.storage.from(bucket).remove(paths);
      if (error) throw new DocumentRepositoryError(error.message);
    }
  }

  /**
   * Só para falha COMPROVADA de criação da tarefa (ver isProvenEnqueueFailure): devolve a tentativa e marca o documento como falho.
   * Em falha ambígua (timeout) a tarefa pode existir: a tentativa continua consumida e o documento fica QUEUED (reconciliador cobre o stale).
   */
  async revertReprocessingClaim(documentId: string) {
    await prisma.$executeRaw`
      UPDATE monitor_documents
      SET status = 'FAILED'::"DocumentStatus", error_message = 'REPROCESS_ENQUEUE_FAILED', reprocess_count = GREATEST(reprocess_count - 1, 0), updated_at = now()
      WHERE id = ${documentId}::uuid AND status = 'QUEUED'::"DocumentStatus"`;
  }
}

export class DocumentRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentRepositoryError';
  }
}
