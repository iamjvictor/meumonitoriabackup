/**
 * Limpeza de originais de livros grandes sem documento (envio não confirmado ou documento excluído).
 * Padrão: SIMULAÇÃO (só conta). `--apply` apaga, no máximo `--max-deletes` (padrão 500) por execução, e só a geração listada.
 * Nunca imprime chave de objeto, nome de arquivo nem URL: só contagens.
 * Uso: DOCUMENT_ORIGINALS_BUCKET=... npx tsx src/scripts/cleanup-unconfirmed-document-originals.ts [--apply] [--max-deletes=N]
 */
import { resolveLargeUploadConfig } from '../config/document-upload-limits.js';
import { cleanupUnconfirmedOriginals } from '../modules/documents/large-upload/incomplete-uploads-cleanup.service.js';
import { createGcsDocumentOriginalStorage } from '../modules/documents/large-upload/original-storage.js';

async function main() {
  const { DocumentRepository } = await import('../repositories/document.repository.js');
  const { prisma } = await import('../lib/prisma.js');
  const config = resolveLargeUploadConfig(process.env);
  if (!config.bucket) throw new Error('DOCUMENT_ORIGINALS_BUCKET não configurado');
  const apply = process.argv.includes('--apply');
  const maxArg = process.argv.find((arg) => arg.startsWith('--max-deletes='));
  const repository = new DocumentRepository();
  try {
    const report = await cleanupUnconfirmedOriginals({
      storage: createGcsDocumentOriginalStorage(process.env),
      references: { findReferenced: (bucket, keys) => repository.findReferencedOriginals(bucket, keys) },
      ticketTtlMs: config.ticketTtlMs,
      dryRun: !apply,
      ...(maxArg ? { maxDeletes: Number(maxArg.split('=')[1]) } : {}),
    });
    console.log(JSON.stringify(report));
  } finally { await prisma.$disconnect(); }
}
main().catch((error) => { console.error('cleanup falhou', error instanceof Error ? error.message : 'erro'); process.exit(1); });
