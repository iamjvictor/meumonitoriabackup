export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8443';

/** True quando a URL pertence à origem da API (única que recebe credenciais e Authorization). */
export function isApiOrigin(url: string, apiUrl: string = API_URL): boolean {
  try {
    return new URL(url, apiUrl).origin === new URL(apiUrl).origin;
  } catch {
    return false;
  }
}

/**
 * xhrSetup do hls.js: credenciais e token só para a API. Segmentos assinados (R2) vão sem
 * cookies e sem Authorization, senão a assinatura SigV4 é recusada e o CORS falha.
 */
export function hlsXhrSetup(xhr: XMLHttpRequest, url: string, apiUrl: string = API_URL) {
  if (!isApiOrigin(url, apiUrl)) return;
  xhr.withCredentials = true;
  const accessToken = window.localStorage.getItem('mm_access_token');
  if (accessToken) xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
}

/** Configuração ABR comum: nível inicial automático e limite pelo tamanho do player. */
export const HLS_ABR_CONFIG = { capLevelToPlayerSize: true, startLevel: -1 } as const;

export type PlaybackLevel = '720p' | '360p';
/** Mapeia a altura do vídeo para o rótulo das variantes (720p/360p). */
export function levelLabel(height: number | undefined | null): PlaybackLevel {
  return height && height >= 540 ? '720p' : '360p';
}
