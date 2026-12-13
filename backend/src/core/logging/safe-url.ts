import { redactPlaybackToken } from '../../modules/video-courses/services/playback-token.js';

/** Único ponto para logar `request.url`: troca o valor do token de reprodução (`pt`) por [REDACTED]. */
export function safeUrlForLog(url: string): string {
  return redactPlaybackToken(url);
}
