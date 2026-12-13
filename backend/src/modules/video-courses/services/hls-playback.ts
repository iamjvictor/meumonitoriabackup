import { pipeline, Transform, type Readable } from 'node:stream';
import { AppError } from '../../../core/errors/app-error.js';
import { createR2VideoDeliveryFromEnv, type VideoDelivery } from '../storage/r2-video-delivery.js';

/**
 * Entrega dos segmentos: VIDEO_PLAYBACK_DELIVERY=r2 manda os segmentos direto do R2 por URL assinada;
 * qualquer outro valor (padrão) mantém o proxy da API sobre o GCS. Trocar o valor é o rollback.
 */
export function playbackDeliveryFromEnv(env: Record<string, string | undefined> = process.env, warn: (line: string) => void = console.warn): VideoDelivery | null {
  if (env.VIDEO_PLAYBACK_DELIVERY?.trim().toLowerCase() !== 'r2') return null;
  const delivery = createR2VideoDeliveryFromEnv(env);
  if (!delivery) warn(JSON.stringify({ level: 'warn', event: 'video.delivery_fallback', reason: 'VIDEO_PLAYBACK_DELIVERY=r2 sem R2_*; usando proxy da API' }));
  return delivery;
}

export function playbackAssetPath(value: string) {
  if (!value || value.length > 300 || !/^[A-Za-z0-9._/-]+$/.test(value) || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new AppError({ code: 'VIDEO_ASSET_NOT_FOUND', statusCode: 404, publicMessage: 'Arquivo de vídeo não encontrado.' });
  }
  return value;
}

export async function readHlsManifest(stream: Readable) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) throw new AppError({ code: 'VIDEO_MANIFEST_INVALID', statusCode: 502, publicMessage: 'A lista de reprodução excede o limite permitido.' });
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Reescreve as referências de uma playlist HLS. Playlists (.m3u8) sempre voltam para a API autenticada;
 * os demais arquivos (segmentos, chaves) usam `segmentUrl` quando informado (ex.: URL assinada do R2),
 * recebendo o caminho do arquivo relativo à pasta HLS do vídeo. `apiQuery` (ex.: `?pt=…`) é anexada às URLs que voltam para a API.
 */
export function rewriteHlsManifest(manifest: string, apiPath: string, manifestPath = 'index.m3u8', segmentUrl?: (assetPath: string) => string, apiQuery = '') {
  const parent = playbackAssetPath(manifestPath).split('/').slice(0, -1).join('/');
  if (/\bURI=(?!")/i.test(manifest)) throw new AppError({ code: 'VIDEO_MANIFEST_INVALID', statusCode: 502, publicMessage: 'A lista de reprodução contém uma referência inválida.' });
  const route = (reference: string) => {
    if (reference.includes('://') || reference.startsWith('/') || reference.includes('..') || reference.includes('?') || reference.includes('#')) {
      throw new AppError({ code: 'VIDEO_MANIFEST_INVALID', statusCode: 502, publicMessage: 'A lista de reprodução contém uma referência inválida.' });
    }
    const safe = playbackAssetPath(parent ? `${parent}/${reference}` : reference);
    if (segmentUrl && !safe.toLowerCase().endsWith('.m3u8')) return segmentUrl(safe);
    return `${apiPath}/${safe.split('/').map(encodeURIComponent).join('/')}${apiQuery}`;
  };
  return manifest
    .replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${route(uri)}"`)
    .replace(/^([^#\r\n][^\r\n]*)$/gm, (line) => route(line.trim()));
}

/** Quantidade de referências de mídia (segmentos) numa playlist de variante; 0 numa playlist mestra. */
export function countHlsSegments(manifest: string) {
  return manifest.split(/\r?\n/).filter((line) => line && !line.startsWith('#') && !line.trim().toLowerCase().endsWith('.m3u8')).length;
}

/** Conta os bytes entregues e informa uma única vez: no fim normal ou quando o cliente aborta (bytes parciais). */
export function countingStream(source: Readable, onDone: (bytes: number, aborted: boolean) => void): Readable {
  let bytes = 0;
  let reported = false;
  const report = (aborted: boolean) => { if (!reported) { reported = true; onDone(bytes, aborted); } };
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) { bytes += chunk.length; callback(null, chunk); },
    flush(callback) { report(false); callback(); },
  });
  counter.once('close', () => report(true));
  pipeline(source, counter, () => undefined);
  return counter;
}
