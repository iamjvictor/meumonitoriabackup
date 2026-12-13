import { AppError } from '../../../core/errors/app-error.js';

/**
 * Origem pública da API para montar playbackUrl/playlists. PUBLIC_API_URL tem prioridade (o front compara essa origem com
 * NEXT_PUBLIC_API_URL para decidir se envia Authorization); Host + protocolo da requisição ficam só como reserva.
 */
export function absoluteApiUrl(request: { protocol: string; headers: { host?: string } }, path: string, publicApiUrl?: string | null) {
  const configured = publicApiUrl?.trim();
  if (configured) {
    let base: URL;
    try { base = new URL(configured); } catch { base = new URL('invalid:'); }
    if ((base.protocol === 'https:' || base.protocol === 'http:') && !base.username && !base.password && !base.search && !base.hash) {
      return `${base.origin}${base.pathname.replace(/\/+$/, '')}${path}`;
    }
    throw new AppError({ code: 'PUBLIC_API_URL_INVALID', statusCode: 500, publicMessage: 'Não foi possível preparar a reprodução.' });
  }
  const host = request.headers.host;
  if (!host || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) throw new AppError({ code: 'PLAYBACK_HOST_INVALID', statusCode: 500, publicMessage: 'Não foi possível preparar a reprodução.' });
  return `${request.protocol}://${host}${path}`;
}
