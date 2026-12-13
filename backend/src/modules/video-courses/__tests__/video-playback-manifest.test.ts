import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteHlsManifest } from '../video-courses.routes.js';

test('rewrites relative HLS segments and key URIs through the authenticated playback proxy', () => {
  const rewritten = rewriteHlsManifest('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin"\nsegments/0001.ts\n', '/api/courses/c1/lessons/l1/playback');
  assert.match(rewritten, /URI="\/api\/courses\/c1\/lessons\/l1\/playback\/keys\/key.bin"/);
  assert.match(rewritten, /\/api\/courses\/c1\/lessons\/l1\/playback\/segments\/0001.ts/);
});

test('rejects absolute and parent traversal references in an HLS manifest', () => {
  assert.throws(() => rewriteHlsManifest('#EXTM3U\n../private/segment.ts\n', '/playback'), /VIDEO_ASSET_NOT_FOUND|VIDEO_MANIFEST_INVALID/);
  assert.throws(() => rewriteHlsManifest('#EXTM3U\nhttps://untrusted.example/segment.ts\n', '/playback'), /VIDEO_MANIFEST_INVALID/);
});


test('child playlist resolves references relative to its own directory', () => {
  const result = rewriteHlsManifest('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="keys/key.bin"\nsegment.ts\n', '/playback', 'high/index.m3u8');
  assert.match(result, /URI="\/playback\/high\/keys\/key.bin"/);
  assert.match(result, /\/playback\/high\/segment.ts/);
});

test('rejects child playlist references that escape or point outside the video', () => {
  for (const reference of ['../other.ts', '/other.ts', 'https://example.test/v.ts', 'segment.ts?token=x', 'segment.ts#x']) {
    assert.throws(() => rewriteHlsManifest(`#EXTM3U\n${reference}\n`, '/playback', 'high/index.m3u8'));
  }
  assert.throws(() => rewriteHlsManifest('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=https://example.test/key\n', '/playback'));
});

test('rejects oversized manifests before concatenating them', async () => {
  const { Readable } = await import('node:stream');
  const { readHlsManifest } = await import('../services/hls-playback.js');
  await assert.rejects(readHlsManifest(Readable.from([Buffer.alloc(1024 * 1024), Buffer.from('x')])));
});

test('com segmentUrl, segmentos e chaves usam a URL externa e playlists continuam na API', async () => {
  const { countHlsSegments } = await import('../services/hls-playback.js');
  const seen: string[] = [];
  const out = rewriteHlsManifest('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6.0,\nsegment-0000.ts\n#EXTINF:6.0,\nsegment-0001.ts\n', '/playback', '720p/index.m3u8',
    (asset) => { seen.push(asset); return `https://cdn.test/${asset}?sig=1`; });
  assert.deepEqual(seen, ['720p/key.bin', '720p/segment-0000.ts', '720p/segment-0001.ts']);
  assert.match(out, /^https:\/\/cdn\.test\/720p\/segment-0000\.ts\?sig=1$/m);
  assert.equal(countHlsSegments(out), 2);
  const master = rewriteHlsManifest('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720p/index.m3u8\n', '/playback', 'master.m3u8', () => 'https://cdn.test/x');
  assert.match(master, /^\/playback\/720p\/index\.m3u8$/m);
  assert.equal(countHlsSegments(master), 0);
});

test('countingStream repassa os bytes e informa o total ao terminar', async () => {
  const { Readable } = await import('node:stream');
  const { countingStream } = await import('../services/hls-playback.js');
  let total = -1;
  const chunks: Buffer[] = [];
  for await (const chunk of countingStream(Readable.from([Buffer.from('abc'), Buffer.from('de')]), (bytes) => { total = bytes; })) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'abcde');
  assert.equal(total, 5);
});

test('countingStream informa bytes parciais quando o cliente aborta, uma única vez', async () => {
  const { Readable } = await import('node:stream');
  const { countingStream } = await import('../services/hls-playback.js');
  const calls: Array<[number, boolean]> = [];
  const stream = countingStream(Readable.from([Buffer.from('abc'), Buffer.from('defgh')]), (bytes, aborted) => calls.push([bytes, aborted]));
  await new Promise<void>((resolve) => stream.once('data', () => { stream.destroy(); resolve(); }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![1], true);
  assert.ok(calls[0]![0] >= 3 && calls[0]![0] < 8);
});

test('flag r2 sem credenciais avisa e cai no proxy', async () => {
  const { playbackDeliveryFromEnv } = await import('../services/hls-playback.js');
  const warnings: string[] = [];
  assert.equal(playbackDeliveryFromEnv({ VIDEO_PLAYBACK_DELIVERY: 'r2' }, (line) => warnings.push(line)), null);
  assert.match(warnings[0]!, /video\.delivery_fallback/);
  assert.equal(playbackDeliveryFromEnv({}, (line) => warnings.push(line)), null);
  assert.equal(warnings.length, 1);
});
