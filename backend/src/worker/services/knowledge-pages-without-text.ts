import { prisma } from '../../lib/prisma.js';

/** Páginas convertidas só com imagem (o OCR de página inteira não achou texto), registradas pelo parser no manifest do lote. */
export function pagesWithoutText(manifests: unknown[]): number[] {
  const pages = new Set<number>();
  for (const manifest of manifests) {
    const entries = (manifest as { pages?: unknown } | null)?.pages;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries as Array<{ pageNumber?: unknown; textRecognition?: unknown } | null>) {
      if (entry?.textRecognition === 'NOT_RECOGNIZED' && Number.isInteger(entry.pageNumber)) pages.add(entry.pageNumber as number);
    }
  }
  return [...pages].sort((a, b) => a - b);
}

export async function findPagesWithoutText(runId: string): Promise<number[]> {
  const batches = await prisma.knowledgeProcessingBatch.findMany({ where: { runId, status: 'COMPLETED' }, select: { manifest: true } });
  return pagesWithoutText(batches.map(({ manifest }) => manifest));
}
