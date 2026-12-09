import { z } from 'zod';

/**
 * Segredo do ticket HMAC do upload direto. String vazia ou só espaços conta como ausente (fallback com aviso);
 * valor preenchido precisa ter pelo menos 32 caracteres.
 */
export const directUploadTicketSecretSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(32).optional(),
);

/**
 * Preferir DIRECT_UPLOAD_TICKET_SECRET (própria, separada da service_role).
 * Sem ela, usa SUPABASE_SERVICE_ROLE_KEY (comportamento anterior) e registra um aviso, sem imprimir o valor.
 */
export function resolveDirectUploadTicketSecret(
  input: { DIRECT_UPLOAD_TICKET_SECRET?: string; SUPABASE_SERVICE_ROLE_KEY: string },
  warn: (event: string, fields: Record<string, unknown>) => void = (event, fields) => console.warn(event, fields),
): string {
  const configured = typeof input.DIRECT_UPLOAD_TICKET_SECRET === 'string' ? input.DIRECT_UPLOAD_TICKET_SECRET.trim() : '';
  if (configured) return input.DIRECT_UPLOAD_TICKET_SECRET!;
  warn('document.direct_upload_secret_fallback', {
    message: 'DIRECT_UPLOAD_TICKET_SECRET ausente ou vazia; usando SUPABASE_SERVICE_ROLE_KEY para assinar o ticket de upload. Defina DIRECT_UPLOAD_TICKET_SECRET.',
  });
  return input.SUPABASE_SERVICE_ROLE_KEY;
}
