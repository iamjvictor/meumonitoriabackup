import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Token curto de leitura para HLS nativo (iOS/Safari), que não consegue enviar Authorization.
 * Vale só para GET de playlists/segmentos de UMA aula de UM aluno, por poucos minutos.
 * Formato: v1.<payload base64url>.<hmac-sha256 base64url>. Nunca vai para log nem para telemetria.
 */
export const PLAYBACK_TOKEN_PARAM = 'pt';
export const DEFAULT_PLAYBACK_TOKEN_TTL_SECONDS = 15 * 60;
const MIN_SECRET_LENGTH = 32;

/** sessionId (opcional): session_id do JWT do aluno que pediu o link; sessão substituída por outro login derruba o link (sessão única). */
export type PlaybackTokenClaims = { userId: string; courseId: string; lessonId: string; expiresAt: number; sessionId?: string };
export type PlaybackTokenFailure = 'MALFORMED' | 'BAD_SIGNATURE' | 'EXPIRED';

export class PlaybackTokenError extends Error {
  constructor(readonly reason: PlaybackTokenFailure) { super(`PLAYBACK_TOKEN_${reason}`); }
}

const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');
const mac = (secret: string, body: string) => createHmac('sha256', secret).update(`v1.${body}`).digest();

/** Segredo ausente ou curto desliga o recurso (a API não emite nem aceita token). */
export function playbackTokenConfigFromEnv(env: Record<string, string | undefined>) {
  const secret = env.VIDEO_PLAYBACK_TOKEN_SECRET?.trim();
  if (!secret || secret.length < MIN_SECRET_LENGTH) return null;
  const ttl = Number(env.VIDEO_PLAYBACK_TOKEN_TTL_SECONDS);
  const ttlSeconds = Number.isInteger(ttl) && ttl >= 60 && ttl <= 3600 ? ttl : DEFAULT_PLAYBACK_TOKEN_TTL_SECONDS;
  return { secret, ttlSeconds };
}

export function signPlaybackToken(config: { secret: string; ttlSeconds: number }, claims: Omit<PlaybackTokenClaims, 'expiresAt'>, now: Date): string {
  const body = b64(JSON.stringify({ u: claims.userId, c: claims.courseId, l: claims.lessonId, e: Math.floor(now.getTime() / 1000) + config.ttlSeconds, ...(claims.sessionId ? { s: claims.sessionId } : {}) }));
  return `v1.${body}.${b64(mac(config.secret, body))}`;
}

export function verifyPlaybackToken(secret: string, token: string, now: Date): PlaybackTokenClaims {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) throw new PlaybackTokenError('MALFORMED');
  const expected = mac(secret, parts[1]);
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new PlaybackTokenError('BAD_SIGNATURE');
  let payload: { u?: unknown; c?: unknown; l?: unknown; e?: unknown; s?: unknown };
  try { payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { throw new PlaybackTokenError('MALFORMED'); }
  if (typeof payload.u !== 'string' || typeof payload.c !== 'string' || typeof payload.l !== 'string' || typeof payload.e !== 'number') throw new PlaybackTokenError('MALFORMED');
  if (payload.e * 1000 <= now.getTime()) throw new PlaybackTokenError('EXPIRED');
  return { userId: payload.u, courseId: payload.c, lessonId: payload.l, expiresAt: payload.e, ...(typeof payload.s === 'string' && payload.s ? { sessionId: payload.s } : {}) };
}

/** Troca o valor do token por [REDACTED] em qualquer URL/linha antes de logar. */
export function redactPlaybackToken(text: string): string {
  return text.replace(new RegExp(`([?&])${PLAYBACK_TOKEN_PARAM}=[^&#\\s"']*`, 'g'), `$1${PLAYBACK_TOKEN_PARAM}=[REDACTED]`);
}
