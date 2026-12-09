/**
 * Limites de upload de documentos do professor, definidos em UM só lugar.
 *
 * - DOCUMENT_UPLOAD_MAX_BYTES: tamanho máximo aceito por arquivo (50 MiB). É o limite do Supabase Storage e do job do parser
 *   (cloud-run-job-fetch.adapter). Vale para o upload direto (URL assinada), que não passa pelo Cloud Run.
 * - DOCUMENT_MULTIPART_MAX_BYTES: o caminho legado (multipart pela API) passa pelo Cloud Run, que corta requisições acima de
 *   ~32 MiB com um 413 em HTML antes de chegar à API. Por isso o multipart fica em 30 MiB; acima disso use o upload direto.
 */
export const DOCUMENT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const DOCUMENT_MULTIPART_MAX_BYTES = 30 * 1024 * 1024;
export const DOCUMENT_UPLOAD_TICKET_TTL_MS = 15 * 60_000;
export const DOCUMENT_ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
] as const;

export function formatMegabytes(bytes: number) {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

/** Corpo do 413 do caminho legado (multipart): o limite é o do legado (30 MiB), não o do upload direto. */
export function documentMultipartTooLargeBody() {
  return {
    error: 'DOCUMENT_TOO_LARGE',
    message: `O arquivo excede ${formatMegabytes(DOCUMENT_MULTIPART_MAX_BYTES)} neste tipo de envio. Use o envio direto (upload-url), de ate ${formatMegabytes(DOCUMENT_UPLOAD_MAX_BYTES)}.`,
    maxBytes: DOCUMENT_MULTIPART_MAX_BYTES,
  };
}
