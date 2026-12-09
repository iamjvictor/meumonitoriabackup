import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import {
  DOCUMENT_ALLOWED_MIME_TYPES, DOCUMENT_UPLOAD_MAX_BYTES, DOCUMENT_UPLOAD_TICKET_TTL_MS, formatMegabytes,
} from '../../config/document-upload-limits.js';
import { documentTagSchema } from '../../models/document.model.js';

export const createDirectUploadSchema = z.object({
  subjectId: z.string().uuid(),
  topicId: z.string().uuid().optional(),
  tag: documentTagSchema,
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(120),
  sizeBytes: z.number().int().positive(),
}).refine((input) => input.tag === 'knowledge' || Boolean(input.topicId), { path: ['topicId'], message: 'Tópico obrigatório para questões e flashcards.' });
export const confirmDirectUploadSchema = z.object({ ticket: z.string().min(20).max(4000) });

export type DirectUploadInput = z.infer<typeof createDirectUploadSchema>;
type TicketPayload = { uid: string; mid: string; did: string; sid: string; tid: string | null; tag: DirectUploadInput['tag']; path: string; name: string; mime: string; size: number; exp: number };

export interface DirectUploadStorage {
  createSignedUploadUrl(path: string): Promise<{ signedUrl: string; token: string }>;
  /** Tamanho e tipo reais do objeto enviado, ou null se ele não existe. */
  getObject(path: string): Promise<{ size: number; contentType: string | null } | null>;
  remove(path: string): Promise<void>;
}
export interface DirectUploadRepository {
  findScope(userId: string, monitorId: string, subjectId: string, topicId?: string): Promise<{ teacherId: string } | null>;
  /** Idempotente por documentId: repetir a confirmação devolve o mesmo documento. */
  createFromStoredObject(input: { documentId: string; teacherId: string; monitorId: string; subjectId: string; topicId: string | null; tag: DirectUploadInput['tag']; originalName: string; storagePath: string; mimeType: string; sizeBytes: number }): Promise<{ id: string; status: string; [key: string]: unknown }>;
}
export type DirectUploadDeps = { storage: DirectUploadStorage; repository: DirectUploadRepository; enqueue: (documentId: string) => Promise<void>; secret: string; now?: () => Date };

const fail = (code: string, statusCode: number, publicMessage: string, internalDetails?: unknown) => new AppError({ code, statusCode, publicMessage, internalDetails });
const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64url');

export class DirectUploadService {
  constructor(private readonly deps: DirectUploadDeps) {}

  private now() { return (this.deps.now ?? (() => new Date()))(); }
  private sign(body: string) { return createHmac('sha256', this.deps.secret).update(`document-upload-ticket:${body}`).digest('base64url'); }

  async createUpload(userId: string, monitorId: string, input: DirectUploadInput) {
    if (input.sizeBytes > DOCUMENT_UPLOAD_MAX_BYTES) {
      throw fail('DOCUMENT_TOO_LARGE', 413, `O arquivo tem ${formatMegabytes(input.sizeBytes)}; o limite é ${formatMegabytes(DOCUMENT_UPLOAD_MAX_BYTES)}.`, { maxBytes: DOCUMENT_UPLOAD_MAX_BYTES });
    }
    if (!(DOCUMENT_ALLOWED_MIME_TYPES as readonly string[]).includes(input.mimeType)) {
      throw fail('UNSUPPORTED_DOCUMENT_TYPE', 415, 'Tipo de arquivo não suportado. Envie PDF, DOC, DOCX ou TXT.');
    }
    const scope = await this.deps.repository.findScope(userId, monitorId, input.subjectId, input.topicId);
    if (!scope) throw fail('DOCUMENT_SCOPE_NOT_FOUND', 404, 'A matéria ou específica não pertence a este Monitor de IA.');
    const documentId = randomUUID();
    const safeName = input.fileName.normalize('NFKD').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.').slice(0, 180);
    const storagePath = `${scope.teacherId}/${monitorId}/${input.subjectId}/${input.topicId ?? 'whole-subject'}/${documentId}-${safeName || 'document'}`;
    const signed = await this.deps.storage.createSignedUploadUrl(storagePath);
    const expiresAt = new Date(this.now().getTime() + DOCUMENT_UPLOAD_TICKET_TTL_MS);
    const payload: TicketPayload = { uid: userId, mid: monitorId, did: documentId, sid: input.subjectId, tid: input.topicId ?? null, tag: input.tag, path: storagePath, name: input.fileName, mime: input.mimeType, size: input.sizeBytes, exp: expiresAt.getTime() };
    const body = b64(JSON.stringify(payload));
    return { documentId, upload: { method: 'PUT' as const, url: signed.signedUrl, token: signed.token, path: storagePath, contentType: input.mimeType }, ticket: `${body}.${this.sign(body)}`, maxBytes: DOCUMENT_UPLOAD_MAX_BYTES, expiresAt: expiresAt.toISOString() };
  }

  private readTicket(userId: string, monitorId: string, ticket: string): TicketPayload {
    const [body, signature] = ticket.split('.');
    const expected = body ? this.sign(body) : '';
    const valid = Boolean(body && signature) && signature!.length === expected.length && timingSafeEqual(Buffer.from(signature!), Buffer.from(expected));
    if (!valid) throw fail('INVALID_UPLOAD_TICKET', 400, 'Upload não reconhecido. Inicie o envio novamente.');
    let payload: TicketPayload;
    try { payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as TicketPayload; } catch { throw fail('INVALID_UPLOAD_TICKET', 400, 'Upload não reconhecido. Inicie o envio novamente.'); }
    if (payload.uid !== userId || payload.mid !== monitorId) throw fail('FORBIDDEN', 403, 'Este upload pertence a outro usuário ou monitor.');
    if (payload.exp < this.now().getTime()) throw fail('UPLOAD_TICKET_EXPIRED', 410, 'O envio expirou. Inicie o envio novamente.');
    return payload;
  }

  async confirmUpload(userId: string, monitorId: string, ticket: string) {
    const payload = this.readTicket(userId, monitorId, ticket);
    const object = await this.deps.storage.getObject(payload.path);
    const actualSize = object?.size ?? null;
    if (!object || actualSize === null) throw fail('UPLOAD_NOT_FOUND', 404, 'O arquivo ainda não foi recebido pelo armazenamento. Reenvie o arquivo.');
    if (actualSize > DOCUMENT_UPLOAD_MAX_BYTES) {
      await this.deps.storage.remove(payload.path);
      throw fail('DOCUMENT_TOO_LARGE', 413, `O arquivo tem ${formatMegabytes(actualSize)}; o limite é ${formatMegabytes(DOCUMENT_UPLOAD_MAX_BYTES)}.`);
    }
    if (actualSize !== payload.size) {
      await this.deps.storage.remove(payload.path);
      throw fail('UPLOAD_SIZE_MISMATCH', 400, 'O tamanho do arquivo enviado não confere com o informado. Reenvie o arquivo.');
    }
    // A URL assinada não amarra o content-type: confere o tipo real gravado com o declarado no ticket.
    const baseType = (value: string | null) => (value ?? '').split(';')[0]!.trim().toLowerCase();
    if (baseType(object.contentType) !== baseType(payload.mime)) {
      await this.deps.storage.remove(payload.path);
      throw fail('UNSUPPORTED_DOCUMENT_TYPE', 415, 'O tipo do arquivo enviado não confere com o informado. Envie PDF, DOC, DOCX ou TXT válidos.');
    }
    const scope = await this.deps.repository.findScope(userId, monitorId, payload.sid, payload.tid ?? undefined);
    if (!scope) throw fail('DOCUMENT_SCOPE_NOT_FOUND', 404, 'A matéria ou específica não pertence a este Monitor de IA.');
    const document = await this.deps.repository.createFromStoredObject({ documentId: payload.did, teacherId: scope.teacherId, monitorId, subjectId: payload.sid, topicId: payload.tid, tag: payload.tag, originalName: payload.name, storagePath: payload.path, mimeType: payload.mime, sizeBytes: actualSize });
    try { await this.deps.enqueue(document.id); } catch (error) { throw fail('DOCUMENT_QUEUE_UNAVAILABLE', 503, 'A fila de processamento está indisponível. Tente confirmar novamente.', error); }
    return document;
  }
}
