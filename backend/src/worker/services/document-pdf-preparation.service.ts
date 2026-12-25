import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LARGE_UPLOAD_ORIGINALS_PREFIX } from '../../config/document-upload-limits.js';
import { PermanentTaskError } from '../../core/tasks/task-queue.js';
import { convertToPdf, DocumentConversionError, openProduced, removePdfEncryption, sharedDirectory } from '../../modules/documents/conversion/convert-to-pdf.js';
import { formatForKey, formatForMime, hasPlausibleSignature, type DocumentFormat } from '../../modules/documents/conversion/document-formats.js';
import { hasEncryptDictionary } from '../../modules/documents/large-upload/pdf-inspection.js';
import type { DocumentOriginalStorage } from '../../modules/documents/large-upload/original-storage.js';

/** Frases mostradas ao professor (liberadas em permanent-errors.ts). */
export const PASSWORD_MESSAGE = 'Este arquivo está protegido por senha. Remova a senha e envie novamente.';
export const TOO_COMPLEX_MESSAGE = 'Não conseguimos abrir este arquivo a tempo. Exporte como PDF no seu computador e envie de novo.';
export const UNREADABLE_MESSAGE = 'Não conseguimos abrir este arquivo. Confira se ele abre no seu computador e envie de novo, de preferência em PDF.';

export type PreparedOriginal = { provider: string; bucket: string; objectKey: string; generation: bigint; sizeBytes: bigint; sha256: string };
type SourceDocument = { id: string; storagePath: string; mimeType: string };

export interface PreparedPdfStore {
  /** null só quando ainda não existe; falha de leitura precisa lançar erro. */
  download(path: string): Promise<Uint8Array | null>;
  /** false = já existia um arquivo ali, que foi mantido. */
  upload(path: string, contents: Buffer): Promise<boolean>;
}
export interface OriginalReferenceWriter {
  /** Aponta o documento para o PDF e registra que, daqui em diante, ele é um PDF. */
  setPdfOriginal(documentId: string, original: PreparedOriginal, converted: boolean): Promise<void>;
}

export type DocumentPdfPreparationDependencies = {
  readingStore: PreparedPdfStore;
  originals: () => DocumentOriginalStorage;
  references: OriginalReferenceWriter;
  /** PDF convertido maior que o bucket de leitura: a cópia reduzida é feita em segundo plano. */
  scheduleReadingCopy?: (documentId: string) => Promise<void>;
  convert?: typeof convertToPdf;
  decrypt?: typeof removePdfEncryption;
};

/** Teto do bucket de leitura; acima disso a cópia de leitura fica para o fluxo próprio. */
const READING_LIMIT_BYTES = 49_000_000;

/**
 * Deixa todo material em PDF antes do leitor, uma única vez por documento: a nova tentativa reaproveita o PDF gravado,
 * então o hash do conteúdo (e com ele o que já foi processado) não muda entre tentativas.
 */
export class DocumentPdfPreparationService {
  constructor(private readonly deps: DocumentPdfPreparationDependencies) {}

  /** Documento no bucket de leitura (DOC, DOCX, TXT ou PDF): devolve sempre os bytes de um PDF. */
  async toPdfBytes(document: SourceDocument, bytes: Uint8Array): Promise<Uint8Array> {
    const format = formatForMime(document.mimeType);
    if (!format || format.engine === 'pdf') return bytes;
    const convertedPath = `${document.storagePath}.convertido.pdf`;
    const existing = await this.deps.readingStore.download(convertedPath);
    if (existing) return existing;
    const pdf = await this.convert(bytes, format);
    if (await this.deps.readingStore.upload(convertedPath, pdf)) return pdf;
    // Outra tentativa gravou antes: vale o arquivo guardado, para o hash ser sempre o mesmo.
    const stored = await this.deps.readingStore.download(convertedPath);
    if (!stored) throw new Error('O PDF convertido não pôde ser relido.');
    return stored;
  }

  /** Original no GCS que o leitor não aceita (PPTX, foto, PDF protegido): deixa em PDF aberto, troca a referência e guarda a cópia de leitura. */
  async convertOriginal(document: SourceDocument, original: { objectKey: string; generation: bigint; sha256: string | null }, teacherId: string): Promise<PreparedOriginal | null> {
    const format = formatForKey(original.objectKey);
    if (!format || (format.engine === 'pdf' && original.sha256)) return null;
    const directory = await sharedDirectory('mmia-original-');
    try {
      const path = join(directory, 'source');
      await this.deps.originals().downloadToFile(original.objectKey, original.generation.toString(), path);
      if (format.engine === 'pdf') return await this.storeDecrypted(document.id, teacherId, path, directory);
      const pdf = await this.convert(await readFile(path), format);
      const fits = pdf.length <= READING_LIMIT_BYTES;
      if (fits) await this.deps.readingStore.upload(document.storagePath, pdf);
      const stored = await this.storeBytes(document.id, teacherId, pdf, true);
      if (!fits) await this.deps.scheduleReadingCopy?.(document.id).catch((error: unknown) => console.warn('Cópia de leitura não agendada', { event: 'monitor.reading_copy_schedule_failed', documentId: document.id, error: error instanceof Error ? error.message : 'unknown' }));
      return stored;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /** PDF do bucket de leitura que vai seguir o caminho em lotes: grava no bucket de originais e cria a referência. */
  async promoteToOriginal(document: SourceDocument, bytes: Uint8Array, teacherId: string): Promise<PreparedOriginal> {
    const pdf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!hasPlausibleSignature(formatForMime('application/pdf')!, pdf)) throw new PermanentTaskError(UNREADABLE_MESSAGE, 'document_unreadable');
    if (!hasEncryptDictionary(pdf)) return this.storeBytes(document.id, teacherId, pdf, false);
    const directory = await sharedDirectory('mmia-decrypt-');
    try {
      const path = join(directory, 'in.pdf');
      await writeFile(path, pdf);
      return await this.storeDecrypted(document.id, teacherId, path, directory);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  /** Trabalha com arquivos, não com o PDF na memória: um livro protegido pode ter 200 MB. */
  private async storeDecrypted(documentId: string, teacherId: string, path: string, directory: string): Promise<PreparedOriginal> {
    const output = join(directory, 'aberto.pdf');
    await chmod(path, 0o666);
    try { await (this.deps.decrypt ?? removePdfEncryption)(path, output); } catch (error) { throw publicConversionError(error); }
    await rm(path, { force: true });
    // Fecha a pasta para o conversor antes de conferir e enviar.
    await chmod(directory, 0o700);
    const handle = await openProduced(output).catch((error) => { throw publicConversionError(error); });
    try {
      const head = Buffer.alloc(5);
      await handle.read(head, 0, 5, 0);
      if (head.toString('latin1') !== '%PDF-') throw new PermanentTaskError(UNREADABLE_MESSAGE, 'document_unreadable');
    } finally { await handle.close(); }
    return this.store(documentId, teacherId, output, false);
  }

  private async convert(bytes: Uint8Array, format: DocumentFormat) {
    const startedAt = Date.now();
    try {
      const pdf = await (this.deps.convert ?? convertToPdf)({ bytes, format });
      console.log('Arquivo convertido para PDF', { event: 'monitor.document_converted_to_pdf', format: format.extension, sourceBytes: bytes.byteLength, pdfBytes: pdf.length, durationMs: Date.now() - startedAt });
      return pdf;
    } catch (error) {
      console.warn('Conversão para PDF falhou', { event: 'monitor.document_conversion_failed', format: format.extension, sourceBytes: bytes.byteLength, durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message.slice(0, 500) : 'unknown' });
      throw publicConversionError(error);
    }
  }

  private async storeBytes(documentId: string, teacherId: string, pdf: Buffer, converted: boolean) {
    // Pasta só da API: o conversor não participa daqui em diante.
    const directory = await mkdtemp(join(tmpdir(), 'mmia-original-pdf-'));
    try {
      const path = join(directory, 'original.pdf');
      await writeFile(path, pdf, { mode: 0o600 });
      return await this.store(documentId, teacherId, path, converted);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  /** A chave vem do conteúdo: repetir a gravação cai no mesmo objeto e não deixa cópias. */
  private async store(documentId: string, teacherId: string, path: string, converted: boolean): Promise<PreparedOriginal> {
    const storage = this.deps.originals();
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    const sha256 = hash.digest('hex');
    const sizeBytes = (await stat(path)).size;
    const objectKey = `${LARGE_UPLOAD_ORIGINALS_PREFIX}${teacherId}/${documentId}/${sha256}.pdf`;
    let metadata = await storage.getMetadata(objectKey);
    if (!metadata) {
      await storage.uploadFromFile(objectKey, path, 'application/pdf');
      metadata = await storage.getMetadata(objectKey);
    }
    if (!metadata || metadata.sizeBytes !== sizeBytes) throw new Error('O PDF preparado não foi confirmado no bucket de originais.');
    const original: PreparedOriginal = { provider: 'gcs', bucket: metadata.bucket, objectKey, generation: BigInt(metadata.generation), sizeBytes: BigInt(sizeBytes), sha256 };
    await this.deps.references.setPdfOriginal(documentId, original, converted);
    return original;
  }
}

function publicConversionError(error: unknown): unknown {
  if (!(error instanceof DocumentConversionError)) return error; // binário ausente, disco: transitório, com detalhe no log
  if (error.code === 'DOCUMENT_CONVERSION_PASSWORD') return new PermanentTaskError(PASSWORD_MESSAGE, 'document_password');
  if (error.code === 'DOCUMENT_CONVERSION_INVALID_FILE') return new PermanentTaskError(UNREADABLE_MESSAGE, 'document_unreadable');
  // O conversor respondeu (não foi derrubado de fora): repetir daria o mesmo resultado e prenderia a fila.
  return new PermanentTaskError(error.code === 'DOCUMENT_CONVERSION_TIMEOUT' ? TOO_COMPLEX_MESSAGE : UNREADABLE_MESSAGE, 'document_conversion_failed');
}
