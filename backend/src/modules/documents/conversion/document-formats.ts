/**
 * Formatos que o professor pode enviar. O pipeline inteiro (leitor, lotes, cópia de leitura) só conhece PDF: tudo o que
 * não é PDF vira PDF uma única vez, antes do processamento.
 */
export type DocumentFormat = {
  mime: string;
  extension: string;
  engine: 'pdf' | 'office' | 'text' | 'image';
  /** O bucket do Supabase só aceita PDF, DOC, DOCX e TXT; os demais vão direto para o bucket de originais (GCS). */
  storage: 'any' | 'originals';
};

export const DOCUMENT_FORMATS: readonly DocumentFormat[] = [
  { mime: 'application/pdf', extension: 'pdf', engine: 'pdf', storage: 'any' },
  { mime: 'application/msword', extension: 'doc', engine: 'office', storage: 'any' },
  { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx', engine: 'office', storage: 'any' },
  { mime: 'text/plain', extension: 'txt', engine: 'text', storage: 'any' },
  { mime: 'application/vnd.ms-powerpoint', extension: 'ppt', engine: 'office', storage: 'originals' },
  { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', extension: 'pptx', engine: 'office', storage: 'originals' },
  { mime: 'application/vnd.oasis.opendocument.presentation', extension: 'odp', engine: 'office', storage: 'originals' },
  { mime: 'application/vnd.oasis.opendocument.text', extension: 'odt', engine: 'office', storage: 'originals' },
  { mime: 'application/rtf', extension: 'rtf', engine: 'office', storage: 'originals' },
  { mime: 'image/png', extension: 'png', engine: 'image', storage: 'originals' },
  { mime: 'image/jpeg', extension: 'jpg', engine: 'image', storage: 'originals' },
  { mime: 'image/webp', extension: 'webp', engine: 'image', storage: 'originals' },
];

const normalizeMime = (mime: string) => mime.split(';')[0]!.trim().toLowerCase();
export function formatForMime(mime: string): DocumentFormat | null {
  return DOCUMENT_FORMATS.find((format) => format.mime === normalizeMime(mime)) ?? null;
}
export function formatForKey(key: string): DocumentFormat | null {
  const extension = /\.([a-z0-9]{2,5})$/i.exec(key)?.[1]?.toLowerCase();
  return DOCUMENT_FORMATS.find((format) => format.extension === extension) ?? null;
}

/** Confere os primeiros bytes com o formato declarado; troca simples (.docx que é .doc) é aceita, pois o conversor lê os dois. */
export function hasPlausibleSignature(format: DocumentFormat, head: Uint8Array): boolean {
  const bytes = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  const ascii = bytes.subarray(0, 1024).toString('latin1');
  if (format.engine === 'pdf') return ascii.includes('%PDF-');
  // O "Unicode" do Bloco de Notas é UTF-16 com marca no início; os bytes nulos ali são normais.
  if (format.engine === 'text') return bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) || bytes.subarray(0, 2).equals(Buffer.from([0xfe, 0xff])) || !bytes.subarray(0, 1024).includes(0);
  if (format.engine === 'office') return ascii.startsWith('PK\u0003\u0004') || ascii.startsWith('{\\rtf') || bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  return bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) || bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    || (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP');
}
