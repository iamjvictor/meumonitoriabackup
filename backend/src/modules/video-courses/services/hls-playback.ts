import type { Readable } from 'node:stream';
import { AppError } from '../../../core/errors/app-error.js';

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

export function rewriteHlsManifest(manifest: string, apiPath: string, manifestPath = 'index.m3u8') {
  const parent = playbackAssetPath(manifestPath).split('/').slice(0, -1).join('/');
  if (/\bURI=(?!")/i.test(manifest)) throw new AppError({ code: 'VIDEO_MANIFEST_INVALID', statusCode: 502, publicMessage: 'A lista de reprodução contém uma referência inválida.' });
  const route = (reference: string) => {
    if (reference.includes('://') || reference.startsWith('/') || reference.includes('..') || reference.includes('?') || reference.includes('#')) {
      throw new AppError({ code: 'VIDEO_MANIFEST_INVALID', statusCode: 502, publicMessage: 'A lista de reprodução contém uma referência inválida.' });
    }
    const safe = playbackAssetPath(parent ? `${parent}/${reference}` : reference);
    return `${apiPath}/${safe.split('/').map(encodeURIComponent).join('/')}`;
  };
  return manifest
    .replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${route(uri)}"`)
    .replace(/^([^#\r\n][^\r\n]*)$/gm, (line) => route(line.trim()));
}
