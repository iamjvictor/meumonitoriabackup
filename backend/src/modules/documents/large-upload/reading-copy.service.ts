import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compressPdfFile, type FileCompressionResult } from '../../../services/pdf-compression.service.js';
import type { DocumentOriginalStorage } from './original-storage.js';

/** Alvo da cópia de leitura: abaixo do limite de 50 MiB do bucket de leitura, com margem. */
export const READING_COPY_TARGET_BYTES = 49_000_000;

export type ReadingCopyDocument = {
  id: string; storagePath: string;
  original: { bucket: string; objectKey: string; generation: string; sizeBytes: number } | null;
};
export interface ReadingCopyStore {
  exists(path: string): Promise<boolean>;
  upload(path: string, contents: Buffer, contentType: string): Promise<void>;
}
export type ReadingCopyOutcome = 'created' | 'already_exists' | 'original_only' | 'not_applicable';

/**
 * Cópia de leitura em segundo plano (fora da requisição). A extração do parser usa SEMPRE o original;
 * esta cópia (< 50 MiB) só serve para guardar e ler. Se a compressão não chegar abaixo do alvo, nada é gravado
 * e o resultado é `original_only`: quem precisar ler usa o original por URL assinada.
 * Idempotente: se a cópia já existe, não refaz. Memória: o original vai para arquivo temporário (streaming),
 * só a cópia final (< 50 MB) é carregada para o upload.
 */
export class ReadingCopyService {
  constructor(private readonly deps: {
    storage: DocumentOriginalStorage;
    store: ReadingCopyStore;
    findDocument: (documentId: string) => Promise<ReadingCopyDocument | null>;
    compress?: (input: { inputPath: string; outputPath: string; targetBytes: number }) => Promise<FileCompressionResult>;
    targetBytes?: number;
    tempDir?: string;
    onEvent?: (event: string, fields: Record<string, unknown>) => void;
  }) {}

  async createForDocument(documentId: string): Promise<ReadingCopyOutcome> {
    const document = await this.deps.findDocument(documentId);
    if (!document?.original) return 'not_applicable';
    if (await this.deps.store.exists(document.storagePath)) return 'already_exists';
    const target = this.deps.targetBytes ?? READING_COPY_TARGET_BYTES;
    const directory = await mkdtemp(join(this.deps.tempDir ?? tmpdir(), 'mmia-reading-copy-'));
    const inputPath = join(directory, 'original.pdf');
    const outputPath = join(directory, 'reading.pdf');
    try {
      await this.deps.storage.downloadToFile(document.original.objectKey, document.original.generation, inputPath);
      let finalPath: string | null = null;
      if ((await stat(inputPath)).size <= target) finalPath = inputPath;
      else {
        const compress = this.deps.compress ?? ((args) => compressPdfFile(args));
        const result = await compress({ inputPath, outputPath, targetBytes: target });
        if (result.ok) finalPath = outputPath;
      }
      if (!finalPath) { this.deps.onEvent?.('document.reading_copy_not_small_enough', { documentId }); return 'original_only'; }
      await this.deps.store.upload(document.storagePath, await readFile(finalPath), 'application/pdf');
      this.deps.onEvent?.('document.reading_copy_created', { documentId });
      return 'created';
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
