import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import type { VideoDelivery } from '../../modules/video-courses/storage/r2-video-delivery.js';
import { contentTypeFor, syncHlsToR2, type HlsSource } from './sync-hls-to-r2.js';

const keys = [
  'video-courses/v1/hls/index.m3u8',
  'video-courses/v1/hls/segment-0000.ts',
  'video-courses/v2/hls/master.m3u8',
  'video-courses/v2/hls/720p/index.m3u8',
  'video-courses/v2/hls/720p/segment-0000.ts',
  'video-courses/v2/source',
  'video-courses/v2/hls/../secret.ts',
];

function fakes(existing: string[]) {
  const r2 = new Map<string, { body: string; contentType: string }>(existing.map((key) => [key, { body: 'old', contentType: 'x' }]));
  const source: HlsSource = {
    async list(prefix) { return keys.filter((key) => key.startsWith(prefix)).map((key) => ({ key, bytes: 10 })); },
    async download(key, destination) { await writeFile(destination, `body:${key}`); },
  };
  const delivery: VideoDelivery = {
    provider: 'r2', bucket: 'b', presignGet: () => '',
    async hasObject(key) { return r2.has(key); },
    async publishFile(key, path, contentType) { const body = await readFile(path, 'utf8'); r2.set(key, { body, contentType }); return { bytes: body.length }; },
  };
  return { r2, source, delivery };
}

test('dry-run não escreve nada e conta só arquivos HLS válidos', async () => {
  const { r2, source, delivery } = fakes([]);
  const summary = await syncHlsToR2({ source, delivery, prefix: 'video-courses/', apply: false, log: () => undefined });
  assert.equal(summary.scanned, 5, 'ignora o original e chaves com ..');
  assert.equal(summary.skipped, 2);
  assert.equal(summary.skippedHls, 1, 'chave de /hls/ fora do padrão é contada para revisão');
  assert.equal(summary.wouldCopy, 5);
  assert.equal(r2.size, 0);
});

test('apply copia o que falta, preserva o que já existe e é idempotente', async () => {
  const { r2, source, delivery } = fakes(['video-courses/v1/hls/index.m3u8']);
  const first = await syncHlsToR2({ source, delivery, prefix: 'video-courses/', apply: true, log: () => undefined });
  assert.equal(first.alreadyInR2, 1);
  assert.equal(first.copied, 4);
  assert.equal(r2.get('video-courses/v1/hls/index.m3u8')!.body, 'old');
  assert.equal(r2.get('video-courses/v2/hls/720p/segment-0000.ts')!.body, 'body:video-courses/v2/hls/720p/segment-0000.ts');
  assert.equal(r2.get('video-courses/v2/hls/720p/segment-0000.ts')!.contentType, 'video/mp2t');
  assert.equal(r2.get('video-courses/v2/hls/master.m3u8')!.contentType, 'application/vnd.apple.mpegurl');
  const second = await syncHlsToR2({ source, delivery, prefix: 'video-courses/', apply: true, log: () => undefined });
  assert.equal(second.copied, 0);
  assert.equal(second.alreadyInR2, 5);
});

test('recusa prefixo fora de video-courses/', async () => {
  const { source, delivery } = fakes([]);
  await assert.rejects(syncHlsToR2({ source, delivery, prefix: '', apply: false }), /SYNC_PREFIX_INVALID/);
  assert.equal(contentTypeFor('a/index.m3u8'), 'application/vnd.apple.mpegurl');
});
