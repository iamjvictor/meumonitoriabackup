import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors/app-error.js';
import {
  CONVERTIBLE_UPLOAD_MAX_BYTES, DOCUMENT_ALLOWED_MIME_TYPES, DOCUMENT_UPLOAD_MAX_BYTES, DOCUMENT_UPLOAD_TICKET_TTL_MS, LARGE_UPLOAD_ORIGINALS_PREFIX, formatMegabytes, type LargeUploadConfig,
} from '../../config/document-upload-limits.js';
import { formatForMime, hasPlausibleSignature, type DocumentFormat } from './conversion/document-formats.js';
import { inspectPdf } from './large-upload/pdf-inspection.js';
import { isSafeObjectKey, type DocumentOriginalStorage } from './large-upload/original-storage.js';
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
type TicketPayload = { /** ausente em tickets antigos = single */ md?: 'single' | 'resumable'; bk?: string; uid: string; mid: string; did: string; sid: string; tid: string | null; tag: DirectUploadInput['tag']; path: string; name: string; mime: string; size: number; exp: number };

export interface DirectUploadStorage {
  createSignedUploadUrl(path: string): Promise<{ signedUrl: string; token: string }>;
  /** Tamanho e tipo reais do objeto enviado, ou null se ele não existe. */
  getObject(path: string): Promise<{ size: number; contentType: string | null } | null>;
  remove(path: string): Promise<void>;
}
export interface DirectUploadRepository {
  findScope(userId: string, monitorId: string, subjectId: string, topicId?: string): Promise<{ teacherId: string } | null>;
  /** Idempotente por documentId: repetir a confirmação devolve o mesmo documento. */
  createFromStoredObject(input: { documentId: string; teacherId: string; monitorId: string; subjectId: string; topicId: string | null; tag: DirectUploadInput['tag']; originalName: string; storagePath: string; mimeType: string; sizeBytes: number; original?: DocumentOriginalRef }): Promise<{ id: string; status: string; [key: string]: unknown }>;
  /** Só o upload retomável usa: documento já criado por uma confirmação anterior (evita reler 500 MB ao repetir). */
  findById?(documentId: string): Promise<{ id: string; status: string; storagePath: string; [key: string]: unknown } | null>;
}
/** Contrato v1 (acordado com o Sênior). O original é gravado uma vez; os lotes recebem esta referência, não os bytes. */
export type DocumentOriginalRef = {
  version: 'document-original-ref/v1'; provider: 'gcs'; bucket: string; objectKey: string;
  /** Inteiro decimal da geração do GCS: fixa o conteúdo (leitura com if_generation_match). */
  generation: string; sizeBytes: number; sha256: string | null; crc32c?: string; contentType: string;
};
export type LargeUploadDeps = { config: LargeUploadConfig; storage: DocumentOriginalStorage };
export type DirectUploadDeps = { storage: DirectUploadStorage; repository: DirectUploadRepository; enqueue: (documentId: string) => Promise<void>; secret: string; now?: () => Date;
  /** Envio retomável de livros grandes. Ausente ou desligado = comportamento anterior. */
  large?: LargeUploadDeps;
  /** Disparado depois da confirmação para gerar a cópia de leitura em segundo plano. Falha aqui nunca derruba a confirmação. */
  scheduleReadingCopy?: (documentId: string) => Promise<void>;
  onEvent?: (event: string, fields: Record<string, unknown>) => void };

const fail = (code: string, statusCode: number, publicMessage: string, internalDetails?: unknown) => new AppError({ code, statusCode, publicMessage, internalDetails });
/** Múltiplo de 256 KiB, exigido pelo GCS para sessões retomáveis em blocos. */
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;
/**
 * Caminho no bucket de leitura (Supabase, até 50 MiB). Nos livros grandes ele aponta para a cópia de leitura, que é
 * criada em segundo plano; o original fica só no GCS, referenciado por DocumentOriginalRef.
 */
export function readingCopyStoragePath(teacherId: string, monitorId: string, subjectId: string, topicId: string | null, documentId: string, fileName: string) {
  const safeName = fileName.normalize('NFKD').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.').slice(0, 180);
  return `${teacherId}/${monitorId}/${subjectId}/${topicId ?? 'whole-subject'}/${documentId}-${safeName || 'document'}`;
}
const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64url');

export class DirectUploadService {
  constructor(private readonly deps: DirectUploadDeps) {}

  private now() { return (this.deps.now ?? (() => new Date()))(); }
  private sign(body: string) { return createHmac('sha256', this.deps.secret).update(`document-upload-ticket:${body}`).digest('base64url'); }

  private largeEnabled() { return this.deps.large?.config.enabled ? this.deps.large : null; }
  /** Teto por tipo: PDF pode chegar ao teto grande (flag ligada); arquivos convertidos vão a 100 MiB só como material de estudo. */
  private maxBytesFor(input: Pick<DirectUploadInput, 'mimeType' | 'tag'>) {
    const large = this.largeEnabled();
    if (!large) return DOCUMENT_UPLOAD_MAX_BYTES;
    if (input.mimeType === 'application/pdf') return large.config.maxBytes;
    return input.tag === 'knowledge' && large.config.conversion ? this.convertibleMaxBytes(large) : DOCUMENT_UPLOAD_MAX_BYTES;
  }
  private convertibleMaxBytes(large: LargeUploadDeps) { return Math.min(CONVERTIBLE_UPLOAD_MAX_BYTES, large.config.maxBytes); }
  private maxBytesByType(large: LargeUploadDeps) { return { pdf: large.config.maxBytes, other: large.config.conversion ? this.convertibleMaxBytes(large) : DOCUMENT_UPLOAD_MAX_BYTES }; }
  private event(event: string, fields: Record<string, unknown>) { try { this.deps.onEvent?.(event, fields); } catch { /* log nunca derruba o envio */ } }

  async createUpload(userId: string, monitorId: string, input: DirectUploadInput, origin?: string) {
    const maxBytes = this.maxBytesFor(input);
    if (input.sizeBytes > maxBytes) {
      throw fail('DOCUMENT_TOO_LARGE', 413, `O arquivo tem ${formatMegabytes(input.sizeBytes)}; o limite é ${formatMegabytes(maxBytes)}.`, { maxBytes });
    }
    const large = this.largeEnabled();
    const format = formatForMime(input.mimeType);
    const accepted = (DOCUMENT_ALLOWED_MIME_TYPES as readonly string[]).includes(input.mimeType);
    const conversion = Boolean(large?.config.conversion);
    if (!accepted && !(conversion && format)) {
      throw fail('UNSUPPORTED_DOCUMENT_TYPE', 415, conversion ? 'Tipo de arquivo não suportado. Envie PDF, Word, PowerPoint, texto ou foto (JPG, PNG).' : 'Tipo de arquivo não suportado. Envie PDF, DOC, DOCX ou TXT.');
    }
    if (!accepted && input.tag !== 'knowledge') {
      throw fail('DOCUMENT_TYPE_TAG_UNSUPPORTED', 415, 'Slides e fotos só podem ser enviados como material de estudo. Para questões ou flashcards, envie PDF, DOC, DOCX ou TXT.');
    }
    // Livro escaneado pode ser leve e ainda ter centenas de páginas: o piso configurável vale só para material de estudo.
    const minBytes = input.tag === 'knowledge' ? large?.config.minBytes ?? DOCUMENT_UPLOAD_MAX_BYTES : DOCUMENT_UPLOAD_MAX_BYTES;
    const resumable = Boolean(large) && (format?.storage === 'originals' || input.sizeBytes > (format?.engine === 'pdf' ? minBytes : DOCUMENT_UPLOAD_MAX_BYTES));
    if (resumable && input.tag !== 'knowledge' && !large!.config.allowQuestions) {
      throw fail('LARGE_DOCUMENT_TAG_UNSUPPORTED', 422, `Arquivos acima de ${formatMegabytes(DOCUMENT_UPLOAD_MAX_BYTES)} só podem ser enviados como material de estudo. Para questões ou flashcards, envie um arquivo de até ${formatMegabytes(DOCUMENT_UPLOAD_MAX_BYTES)}.`);
    }
    const scope = await this.deps.repository.findScope(userId, monitorId, input.subjectId, input.topicId);
    if (!scope) throw fail('DOCUMENT_SCOPE_NOT_FOUND', 404, 'A matéria ou específica não pertence a este Monitor de IA.');
    const documentId = randomUUID();
    if (resumable) return this.createResumable({ format: format!, userId, monitorId, input, documentId, teacherId: scope.teacherId, origin, large: large! });
    const storagePath = readingCopyStoragePath(scope.teacherId, monitorId, input.subjectId, input.topicId ?? null, documentId, input.fileName);
    const signed = await this.deps.storage.createSignedUploadUrl(storagePath);
    const expiresAt = new Date(this.now().getTime() + DOCUMENT_UPLOAD_TICKET_TTL_MS);
    const payload: TicketPayload = { uid: userId, mid: monitorId, did: documentId, sid: input.subjectId, tid: input.topicId ?? null, tag: input.tag, path: storagePath, name: input.fileName, mime: input.mimeType, size: input.sizeBytes, exp: expiresAt.getTime() };
    const body = b64(JSON.stringify(payload));
    return { documentId, uploadMode: 'single' as const, upload: { method: 'PUT' as const, url: signed.signedUrl, token: signed.token, path: storagePath, contentType: input.mimeType }, ticket: `${body}.${this.sign(body)}`, maxBytes: DOCUMENT_UPLOAD_MAX_BYTES, ...(large ? { maxBytesByType: this.maxBytesByType(large) } : {}), expiresAt: expiresAt.toISOString() };
  }

  private async createResumable(args: { format: DocumentFormat; userId: string; monitorId: string; input: DirectUploadInput; documentId: string; teacherId: string; origin: string | undefined; large: LargeUploadDeps }) {
    const { format, userId, monitorId, input, documentId, teacherId, origin, large } = args;
    // O nome do arquivo do professor nunca entra na chave: ela é só ids (sem dado pessoal em log, URL ou erro).
    const key = `${LARGE_UPLOAD_ORIGINALS_PREFIX}${teacherId}/${documentId}/${randomUUID()}.${format.extension}`;
    let sessionUrl: string;
    try { sessionUrl = await large.storage.createResumableSession(key, format.mime, origin); }
    catch (error) { throw fail('UPLOAD_SESSION_UNAVAILABLE', 503, 'Não foi possível iniciar o envio agora. Tente novamente em instantes.', error); }
    const expiresAt = new Date(this.now().getTime() + large.config.ticketTtlMs);
    const payload: TicketPayload = { md: 'resumable', bk: large.storage.bucket, uid: userId, mid: monitorId, did: documentId, sid: input.subjectId, tid: input.topicId ?? null, tag: input.tag, path: key, name: input.fileName, mime: format.mime, size: input.sizeBytes, exp: expiresAt.getTime() };
    const body = b64(JSON.stringify(payload));
    this.event('document.large_upload_session_created', { documentId, sizeBytes: input.sizeBytes });
    return {
      documentId, uploadMode: 'resumable' as const,
      upload: { method: 'PUT' as const, url: sessionUrl, path: key, contentType: format.mime, chunkSize: RESUMABLE_CHUNK_BYTES },
      ticket: `${body}.${this.sign(body)}`, maxBytes: this.maxBytesFor(input),
      maxBytesByType: this.maxBytesByType(large), expiresAt: expiresAt.toISOString(),
    };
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
    if (payload.md === 'resumable') return this.confirmResumable(userId, monitorId, payload);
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

  private async discard(storage: DocumentOriginalStorage, key: string, generation: string) {
    try { await storage.deleteGeneration(key, generation); } catch (error) { this.event('document.large_upload_discard_failed', { reason: error instanceof Error ? error.name : 'unknown' }); }
  }

  /**
   * Confirmação do envio retomável. Idempotente: repetir devolve o mesmo documento sem reler o arquivo.
   * Confere dono/monitor/escopo (ticket + banco), tamanho e tipo reais, assinatura %PDF-, fim do arquivo e criptografia.
   * Arquivo recusado é apagado do bucket (só a geração conferida).
   */
  private async confirmResumable(userId: string, monitorId: string, payload: TicketPayload) {
    const large = this.deps.large;
    if (!large) throw fail('LARGE_UPLOAD_UNAVAILABLE', 503, 'O envio de arquivos grandes está indisponível no momento. Tente novamente mais tarde.');
    if (payload.bk !== large.storage.bucket || !payload.path.startsWith(LARGE_UPLOAD_ORIGINALS_PREFIX) || !isSafeObjectKey(payload.path)) {
      throw fail('INVALID_UPLOAD_TICKET', 400, 'Upload não reconhecido. Inicie o envio novamente.');
    }
    const existing = await this.deps.repository.findById?.(payload.did);
    if (existing) { await this.enqueueAfterConfirm(existing.id, payload.mime); return existing; }
    const format = formatForMime(payload.mime);
    if (!format) throw fail('INVALID_UPLOAD_TICKET', 400, 'Upload não reconhecido. Inicie o envio novamente.');

    const scope = await this.deps.repository.findScope(userId, monitorId, payload.sid, payload.tid ?? undefined);
    if (!scope) throw fail('DOCUMENT_SCOPE_NOT_FOUND', 404, 'A matéria ou específica não pertence a este Monitor de IA.');
    const object = await large.storage.getMetadata(payload.path);
    if (!object) throw fail('UPLOAD_NOT_FOUND', 404, 'O envio ainda não terminou. Retome o envio do ponto em que parou.');
    if (object.sizeBytes > large.config.maxBytes) {
      await this.discard(large.storage, payload.path, object.generation);
      throw fail('DOCUMENT_TOO_LARGE', 413, `O arquivo tem ${formatMegabytes(object.sizeBytes)}; o limite é ${formatMegabytes(large.config.maxBytes)}.`);
    }
    if (object.sizeBytes !== payload.size) {
      await this.discard(large.storage, payload.path, object.generation);
      throw fail('UPLOAD_SIZE_MISMATCH', 400, 'O tamanho do arquivo enviado não confere com o informado. Reenvie o arquivo.');
    }
    if ((object.contentType ?? '').split(';')[0]!.trim().toLowerCase() !== format.mime) {
      await this.discard(large.storage, payload.path, object.generation);
      throw fail('UNSUPPORTED_DOCUMENT_TYPE', 415, 'O tipo do arquivo enviado não confere com o informado. Reenvie o arquivo.');
    }
    // Só o PDF pronto para o leitor recebe hash aqui. Sem hash, o worker converte (ou desprotege) antes de processar.
    const inspection = format.engine === 'pdf'
      ? await inspectPdf({
        readRange: (start, end) => large.storage.readRange(payload.path, object.generation, start, end),
        stream: () => large.storage.readStream(payload.path, object.generation),
      }, object.sizeBytes)
      : null;
    if (!inspection && !hasPlausibleSignature(format, await large.storage.readRange(payload.path, object.generation, 0, Math.min(1024, object.sizeBytes) - 1))) {
      await this.discard(large.storage, payload.path, object.generation);
      throw fail('INVALID_DOCUMENT', 422, 'Não conseguimos reconhecer este arquivo. Confira se ele abre no seu computador e envie de novo.');
    }
    if (inspection?.ok && inspection.encrypted && !large.config.conversion) {
      await this.discard(large.storage, payload.path, object.generation);
      throw fail('PDF_ENCRYPTED', 422, 'Este PDF está protegido por senha. Remova a proteção e envie novamente.');
    }
    if (inspection && !inspection.ok) {
      await this.discard(large.storage, payload.path, object.generation);
      if (inspection.reason === 'TRUNCATED') throw fail('PDF_INCOMPLETE', 422, 'O PDF parece incompleto ou corrompido. Reenvie o arquivo.');
      throw fail('INVALID_PDF', 422, 'O arquivo não é um PDF válido. Envie um PDF.');
    }
    const original: DocumentOriginalRef = {
      version: 'document-original-ref/v1', provider: 'gcs', bucket: object.bucket, objectKey: payload.path, generation: object.generation,
      sizeBytes: object.sizeBytes, sha256: inspection && !inspection.encrypted ? inspection.sha256 : null, ...(object.crc32c ? { crc32c: object.crc32c } : {}), contentType: format.mime,
    };
    const document = await this.deps.repository.createFromStoredObject({
      documentId: payload.did, teacherId: scope.teacherId, monitorId, subjectId: payload.sid, topicId: payload.tid, tag: payload.tag,
      originalName: payload.name, storagePath: readingCopyStoragePath(scope.teacherId, monitorId, payload.sid, payload.tid, payload.did, format.engine === 'pdf' ? payload.name : `${payload.name}.pdf`), mimeType: format.mime, sizeBytes: object.sizeBytes, original,
    });
    this.event('document.large_upload_confirmed', { documentId: document.id, sizeBytes: object.sizeBytes });
    await this.enqueueAfterConfirm(document.id, format.mime);
    return document;
  }

  private async enqueueAfterConfirm(documentId: string, mimeType: string) {
    try { await this.deps.enqueue(documentId); } catch (error) { throw fail('DOCUMENT_QUEUE_UNAVAILABLE', 503, 'A fila de processamento está indisponível. Tente confirmar novamente.', error); }
    // Arquivo convertido: a cópia de leitura nasce junto com a conversão.
    if (this.deps.scheduleReadingCopy && mimeType === 'application/pdf') {
      try { await this.deps.scheduleReadingCopy(documentId); } catch (error) { this.event('document.reading_copy_schedule_failed', { documentId, reason: error instanceof Error ? error.name : 'unknown' }); }
    }
  }
}
