import { AppError } from '../core/errors/app-error.js';
import { safeUrlForLog } from '../core/logging/safe-url.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createDirectUploadSchema, confirmDirectUploadSchema, type DirectUploadService } from '../modules/documents/direct-upload.service.js';
import { DOCUMENT_MULTIPART_MAX_BYTES, documentMultipartTooLargeBody } from '../config/document-upload-limits.js';
import { uploadDocumentSchema } from '../models/document.model.js';
import { DocumentRepositoryError } from '../repositories/document.repository.js';
import { DocumentQueueError, DocumentService } from '../services/document.service.js';
import { prisma } from '../lib/prisma.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DocumentParams = { monitorId: string };
type ProcessingParams = { monitorId: string; documentId: string };

type KnowledgeProgressScope = { userId: string; monitorId: string; documentId: string };
type KnowledgeProgressReader = (scope: KnowledgeProgressScope) => Promise<Record<string, unknown> | null>;

async function queryKnowledgeProgress(scope: KnowledgeProgressScope) {
  const run = await prisma.knowledgeProcessingRun.findFirst({
    where: {
      documentId: scope.documentId,
      monitorId: scope.monitorId,
      document: { monitor: { teacher: { userId: scope.userId } } },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, status: true, pageCount: true, consumedSeconds: true, pageBudgetSeconds: true,
      heartbeatAt: true, createdAt: true, updatedAt: true,
      batches: { orderBy: { pageStart: 'asc' }, select: { pageStart: true, pageEnd: true, status: true, attempts: true, startedAt: true, completedAt: true } },
    },
  });
  if (!run) return null;
  const completedBatches = run.batches.filter((batch) => batch.status === 'COMPLETED');
  const completedPages = completedBatches.reduce((sum, batch) => sum + batch.pageEnd - batch.pageStart + 1, 0);
  const failedPages = run.batches.filter((batch) => batch.status === 'FAILED').reduce((sum, batch) => sum + batch.pageEnd - batch.pageStart + 1, 0);
  const activeBatch = run.batches.find((batch) => batch.status === 'RUNNING');
  return {
    runId: run.id,
    status: run.status,
    pageCount: run.pageCount,
    completedPages,
    failedPages,
    progressPercent: run.pageCount ? Math.round((completedPages / run.pageCount) * 100) : 0,
    consumedSeconds: run.consumedSeconds,
    pageBudgetSeconds: run.pageBudgetSeconds,
    heartbeatAt: run.heartbeatAt,
    updatedAt: run.updatedAt,
    activeBatch: activeBatch ? { pageStart: activeBatch.pageStart, pageEnd: activeBatch.pageEnd, attempts: activeBatch.attempts, startedAt: activeBatch.startedAt } : null,
    batches: run.batches.map((batch) => ({
      pageStart: batch.pageStart, pageEnd: batch.pageEnd, status: batch.status,
      attempts: batch.attempts, startedAt: batch.startedAt, completedAt: batch.completedAt,
    })),
    lastCompletedPage: completedBatches.at(-1)?.pageEnd ?? 0,
    totalBatches: run.batches.length,
    completedBatches: completedBatches.length,
  };
}

/** Origem do navegador para o CORS da sessão retomável; qualquer valor que não seja uma origem http(s) é ignorado. */
function safeRequestOrigin(value: string | undefined) {
  if (!value) return undefined;
  try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : undefined; } catch { return undefined; }
}

export class DocumentController {
  constructor(
    private readonly service: DocumentService,
    private readonly readKnowledgeProgress: KnowledgeProgressReader = queryKnowledgeProgress,
    private readonly directUpload?: DirectUploadService,
  ) {}

  async upload(request: FastifyRequest<{ Params: DocumentParams }>, reply: FastifyReply) {
    const startedAt = Date.now();

    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sessao de usuario obrigatoria.' });
    if (request.user.role !== 'teacher') return reply.code(403).send({ error: 'FORBIDDEN', message: 'Apenas professores podem enviar documentos.' });

    console.log('Upload de documento recebido', {
      event: 'monitor.document_upload_received',
      requestId: request.id,
      userId: request.user.id,
      monitorId: request.params.monitorId,
      method: request.method,
      url: safeUrlForLog(request.url),
      contentType: request.headers['content-type'],
    });

    const fields: Record<string, string> = {};
    let uploadedFile: { filename: string; mimetype: string; buffer: Buffer } | null = null;

    try {
      for await (const part of request.parts({ limits: { fileSize: DOCUMENT_MULTIPART_MAX_BYTES, files: 1 } })) {
        if (part.type === 'file') {
          if (uploadedFile) return reply.code(400).send({ error: 'TOO_MANY_FILES', message: 'Envie apenas um arquivo por requisicao.' });

          // O stream precisa ser consumido antes de continuar iterando o multipart.
          const buffer = await part.toBuffer();
          uploadedFile = {
            filename: part.filename,
            mimetype: part.mimetype,
            buffer,
          };

        } else {
          fields[part.fieldname] = String(part.value);
        }
      }

      if (!uploadedFile) return reply.code(400).send({ error: 'FILE_REQUIRED', message: 'Envie um arquivo no campo file.' });

      const parsed = uploadDocumentSchema.safeParse({
        subjectId: fields.subjectId,
        topicId: fields.topicId || undefined,
        tag: fields.tag,
      });

      if (!parsed.success) {
        console.log('Upload rejeitado na validacao dos campos', {
          event: 'monitor.document_upload_validation_failed',
          requestId: request.id,
          userId: request.user.id,
          monitorId: request.params.monitorId,
          invalidFields: Object.keys(parsed.error.flatten().fieldErrors),
        });
        return reply.code(400).send({
          error: 'VALIDATION_ERROR',
          message: 'Escopo ou tag do documento invalidos.',
          details: parsed.error.flatten().fieldErrors,
        });
      }

      const result = await this.service.upload(request.user.id, request.params.monitorId, parsed.data, {
        buffer: uploadedFile.buffer,
        originalName: uploadedFile.filename,
        mimeType: uploadedFile.mimetype,
        sizeBytes: uploadedFile.buffer.length,
      });

      if (result.kind === 'SCOPE_NOT_FOUND') {
        console.log('Escopo do documento nao encontrado', {
          event: 'monitor.document_scope_not_found',
          requestId: request.id,
          monitorId: request.params.monitorId,
          subjectId: parsed.data.subjectId,
          topicId: parsed.data.topicId,
        });
        return reply.code(404).send({ error: 'DOCUMENT_SCOPE_NOT_FOUND', message: 'A materia ou especifica nao pertence a este Monitor de IA.' });
      }

      console.log('Documento colocado na fila', {
        event: 'monitor.document_upload_completed',
        requestId: request.id,
        userId: request.user.id,
        monitorId: request.params.monitorId,
        documentId: result.document.id,
        tag: result.document.tag,
        status: result.document.status,
        durationMs: Date.now() - startedAt,
      });

      return reply.code(201).send({ data: result.document });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'FST_REQ_FILE_TOO_LARGE') {
        return reply.code(413).send(documentMultipartTooLargeBody());
      }

      if (error instanceof DocumentRepositoryError) {
        console.log('Falha no storage do documento', { event: 'monitor.document_storage_failed', requestId: request.id, userId: request.user.id, error });
        return reply.code(502).send({ error: 'DOCUMENT_STORAGE_FAILED', message: 'Nao foi possivel salvar o documento.' });
      }

      if (error instanceof DocumentQueueError) {
        console.log('Falha ao publicar documento na fila BullMQ', {
          event: 'monitor.document_queue_publish_failed',
          requestId: request.id,
          userId: request.user.id,
          error,
        });
        return reply.code(503).send({ error: 'DOCUMENT_QUEUE_UNAVAILABLE', message: 'A fila de processamento esta indisponivel. Tente novamente.' });
      }

      console.log('Falha ao colocar documento na fila', {
        event: 'monitor.document_upload_failed',
        requestId: request.id,
        userId: request.user.id,
        monitorId: request.params.monitorId,
        error,
      });
      return reply.code(500).send({ error: 'DOCUMENT_UPLOAD_FAILED', message: 'Nao foi possivel enviar o documento.' });
    }
  }

  private requireDirectUpload() {
    if (!this.directUpload) throw new Error('DIRECT_UPLOAD_NOT_CONFIGURED');
    return this.directUpload;
  }

  async createDirectUpload(request: FastifyRequest<{ Params: DocumentParams }>, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sessao de usuario obrigatoria.' });
    if (request.user.role !== 'teacher') return reply.code(403).send({ error: 'FORBIDDEN', message: 'Apenas professores podem enviar documentos.' });
    const parsed = createDirectUploadSchema.safeParse(request.body);
    if (!parsed.success) {
      const fields = parsed.error.flatten().fieldErrors as Record<string, string[] | undefined>;
      const message = fields.sizeBytes ? 'Este arquivo está vazio. Confira o arquivo no seu computador e envie de novo.'
        : fields.fileName ? 'O nome do arquivo é inválido ou longo demais. Renomeie o arquivo e envie de novo.'
          : 'Não foi possível reconhecer os dados deste arquivo. Escolha o arquivo e envie de novo.';
      return reply.code(400).send({ error: 'VALIDATION_ERROR', message, details: fields });
    }
    const result = await this.requireDirectUpload().createUpload(request.user.id, request.params.monitorId, parsed.data, safeRequestOrigin(request.headers.origin));
    return reply.code(201).send({ data: result });
  }

  async confirmDirectUpload(request: FastifyRequest<{ Params: DocumentParams }>, reply: FastifyReply) {
    if (!request.user) return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sessao de usuario obrigatoria.' });
    if (request.user.role !== 'teacher') return reply.code(403).send({ error: 'FORBIDDEN', message: 'Apenas professores podem enviar documentos.' });
    const parsed = confirmDirectUploadSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'VALIDATION_ERROR', message: 'Upload nao informado.' });
    const document = await this.requireDirectUpload().confirmUpload(request.user.id, request.params.monitorId, parsed.data.ticket);
    return reply.code(201).send({ data: document });
  }

  async processingStatus(
    request: FastifyRequest<{ Params: ProcessingParams }>,
    reply: FastifyReply,
  ) {
    if (!request.user) {
      return reply.code(401).send({ error: 'UNAUTHENTICATED', message: 'Sessao de usuario obrigatoria.' });
    }

    const document = await this.service.findProcessingStatus(
      request.user.id,
      request.params.monitorId,
      request.params.documentId,
    );

    if (!document) {
      return reply.code(404).send({ error: 'DOCUMENT_NOT_FOUND', message: 'Documento nao encontrado.' });
    }

    const knowledgeProcessing = document.tag === 'KNOWLEDGE_BASE'
      ? await this.readKnowledgeProgress({
        userId: request.user.id,
        monitorId: request.params.monitorId,
        documentId: request.params.documentId,
      })
      : null;
    return reply.send({ data: { ...document, ...(knowledgeProcessing ? { knowledgeProcessing } : {}) } });
  }

  async reprocess(
    request: FastifyRequest<{ Params: ProcessingParams }>,
    reply: FastifyReply,
  ) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão de usuário obrigatória.' });
    if (request.user.role !== 'teacher') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Apenas professores podem reprocessar documentos.' });

    if (!UUID.test(request.params.monitorId) || !UUID.test(request.params.documentId)) throw new AppError({ code: 'DOCUMENT_NOT_FOUND', statusCode: 404, publicMessage: 'Documento não encontrado.' });
    const result = await this.service.reprocess(
      request.user.id,
      request.params.monitorId,
      request.params.documentId,
    );
    if (result.kind === 'NOT_FOUND') throw new AppError({ code: 'DOCUMENT_NOT_FOUND', statusCode: 404, publicMessage: 'Documento não encontrado.' });
    if (result.kind === 'ALREADY_ACTIVE') throw new AppError({ code: 'DOCUMENT_ALREADY_PROCESSING', statusCode: 409, publicMessage: 'Este documento já está na fila ou sendo processado.' });
    if (result.kind === 'LIMIT_REACHED') throw new AppError({ code: 'REPROCESS_LIMIT_REACHED', statusCode: 409, publicMessage: 'Limite de tentativas atingido. Envie o arquivo novamente ou fale com o suporte.' });
    const { kind: _kind, ...data } = result;
    return reply.code(202).send({ data });
  }

  async remove(request: FastifyRequest<{ Params: ProcessingParams }>, reply: FastifyReply) {
    if (!request.user) throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão de usuário obrigatória.' });
    if (request.user.role !== 'teacher') throw new AppError({ code: 'FORBIDDEN', statusCode: 403, publicMessage: 'Apenas professores podem excluir documentos.' });
    const { monitorId, documentId } = request.params;
    if (!UUID.test(monitorId) || !UUID.test(documentId)) throw new AppError({ code: 'DOCUMENT_NOT_FOUND', statusCode: 404, publicMessage: 'Documento não encontrado.' });
    const result = await this.service.remove(request.user.id, monitorId, documentId);
    if (result.kind === 'NOT_FOUND') throw new AppError({ code: 'DOCUMENT_NOT_FOUND', statusCode: 404, publicMessage: 'Documento não encontrado.' });
    if (result.kind === 'MANAGED_BY_COURSE') throw new AppError({ code: 'DOCUMENT_MANAGED_BY_COURSE', statusCode: 409, publicMessage: 'Este material vem de uma videoaula e não pode ser excluído por aqui.' });
    if (result.kind === 'IN_USE_BY_QUESTIONS') throw new AppError({ code: 'DOCUMENT_IN_USE_BY_QUESTIONS', statusCode: 409, publicMessage: `Este arquivo tem figuras usadas em ${result.questionsWithImages === 1 ? '1 questão' : `${result.questionsWithImages} questões`}. Recuse essas questões antes de excluir o arquivo.` });
    return reply.code(204).send();
  }
}
