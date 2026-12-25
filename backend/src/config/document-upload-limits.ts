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
/** Word, slides e fotos: o arquivo inteiro é convertido na memória da API, por isso o teto é menor que o do PDF. */
export const CONVERTIBLE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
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

/**
 * Envio de livros grandes (PDF de professor acima de 50 MiB) por sessão retomável direto para um bucket GCS privado.
 * Desligado por padrão: sem a flag, nenhum caminho novo é usado e o limite continua DOCUMENT_UPLOAD_MAX_BYTES.
 */
export const LARGE_UPLOAD_DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
export const LARGE_UPLOAD_DEFAULT_TICKET_TTL_MS = 24 * 60 * 60_000;
export const LARGE_UPLOAD_ORIGINALS_PREFIX = 'originals/';

export type LargeUploadConfig = { enabled: boolean; maxBytes: number; ticketTtlMs: number; bucket: string | null; allowQuestions: boolean; /** Aceita também slides, fotos e Word grande, convertidos no worker (DOCUMENT_CONVERSION_ENABLED). */ conversion?: boolean; /** Acima disto, PDF de material de estudo segue o caminho de livros. Nunca passa de DOCUMENT_UPLOAD_MAX_BYTES. */ minBytes?: number };

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return value !== undefined && value.trim() !== '' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveLargeUploadConfig(source: Record<string, string | undefined> = process.env): LargeUploadConfig {
  const bucket = source.DOCUMENT_ORIGINALS_BUCKET?.trim() || null;
  const maxBytes = Math.max(DOCUMENT_UPLOAD_MAX_BYTES, positiveInt(source.LARGE_DOCUMENT_UPLOAD_MAX_BYTES, LARGE_UPLOAD_DEFAULT_MAX_BYTES));
  // Sem bucket configurado a flag não faz nada: nunca assina uma sessão sem destino.
  return {
    enabled: source.LARGE_DOCUMENT_UPLOAD_ENABLED === 'true' && bucket !== null,
    maxBytes,
    ticketTtlMs: positiveInt(source.LARGE_DOCUMENT_UPLOAD_TICKET_TTL_MS, LARGE_UPLOAD_DEFAULT_TICKET_TTL_MS),
    bucket,
    conversion: source.DOCUMENT_CONVERSION_ENABLED === 'true',
    allowQuestions: source.LARGE_DOCUMENT_UPLOAD_ALLOW_QUESTIONS === 'true',
    minBytes: Math.min(DOCUMENT_UPLOAD_MAX_BYTES, positiveInt(source.LARGE_DOCUMENT_UPLOAD_MIN_BYTES, DOCUMENT_UPLOAD_MAX_BYTES)),
  };
}
