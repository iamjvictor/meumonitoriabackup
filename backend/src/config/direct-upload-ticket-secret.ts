/**
 * Segredo do ticket HMAC do upload direto. Preferir DIRECT_UPLOAD_TICKET_SECRET (própria, separada da service_role).
 * Sem ela, usa SUPABASE_SERVICE_ROLE_KEY (comportamento anterior) e registra um aviso, sem imprimir o valor.
 */
export function resolveDirectUploadTicketSecret(
  input: { DIRECT_UPLOAD_TICKET_SECRET?: string; SUPABASE_SERVICE_ROLE_KEY: string },
  warn: (event: string, fields: Record<string, unknown>) => void = (event, fields) => console.warn(event, fields),
): string {
  if (input.DIRECT_UPLOAD_TICKET_SECRET) return input.DIRECT_UPLOAD_TICKET_SECRET;
  warn('document.direct_upload_secret_fallback', {
    message: 'DIRECT_UPLOAD_TICKET_SECRET ausente; usando SUPABASE_SERVICE_ROLE_KEY para assinar o ticket de upload. Defina DIRECT_UPLOAD_TICKET_SECRET.',
  });
  return input.SUPABASE_SERVICE_ROLE_KEY;
}
