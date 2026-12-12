import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createR2VideoDelivery, createR2VideoDeliveryFromEnv, type R2Fetch } from '../storage/r2-video-delivery.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const base = { accountId: ACCOUNT, bucket: 'videos-test', accessKeyId: 'AKIDTEST', secretAccessKey: 'secret-test' };
const fixedNow = new Date('2026-12-12T10:20:30.000Z');

// Referência independente do SigV4 (query string) para detectar regressões de assinatura.
function expectedSignature(canonicalQuery: string, path: string, host: string) {
  const h = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
  const canonical = `GET\n${path}\n${canonicalQuery}\nhost:${host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const toSign = `AWS4-HMAC-SHA256\n20261212T102030Z\n20261212/auto/s3/aws4_request\n${createHash('sha256').update(canonical).digest('hex')}`;
  const key = h(h(h(h('AWS4secret-test', '20261212'), 'auto'), 's3'), 'aws4_request');
  return createHmac('sha256', key).update(toSign).digest('hex');
}

test('URL assinada de leitura: path-style, região auto, TTL padrão de 6 h e assinatura SigV4 correta', () => {
  const url = new URL(createR2VideoDelivery(base).presignGet('video-courses/v1/hls/720p/segment-0000.ts', fixedNow));
  assert.equal(url.origin, `https://${ACCOUNT}.r2.cloudflarestorage.com`);
  assert.equal(url.pathname, '/videos-test/video-courses/v1/hls/720p/segment-0000.ts');
  assert.equal(url.searchParams.get('X-Amz-Credential'), 'AKIDTEST/20261212/auto/s3/aws4_request');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '21600');
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
  const canonicalQuery = url.search.slice(1).split('&').filter((part) => !part.startsWith('X-Amz-Signature=')).join('&');
  assert.equal(url.searchParams.get('X-Amz-Signature'), expectedSignature(canonicalQuery, url.pathname, url.host));
});

test('assinatura é determinística e muda com chave, horário e TTL', () => {
  const delivery = createR2VideoDelivery(base);
  const a = delivery.presignGet('k/a.ts', fixedNow);
  assert.equal(a, delivery.presignGet('k/a.ts', fixedNow));
  assert.notEqual(a, delivery.presignGet('k/b.ts', fixedNow));
  assert.notEqual(a, delivery.presignGet('k/a.ts', new Date(fixedNow.getTime() + 1000)));
  assert.match(createR2VideoDelivery({ ...base, ttlSeconds: 600 }).presignGet('k/a.ts', fixedNow), /X-Amz-Expires=600/);
});

test('rejeita chaves perigosas, bucket inválido, TTL fora do limite e endpoint inseguro', () => {
  const delivery = createR2VideoDelivery(base);
  for (const key of ['../x.ts', '/abs.ts', 'a//b.ts', 'a/./b.ts', 'a b.ts', 'a?x=1', '']) {
    assert.throws(() => delivery.presignGet(key, fixedNow), /R2_OBJECT_KEY_INVALID/, key);
  }
  assert.throws(() => createR2VideoDelivery({ ...base, bucket: 'Bad_Bucket' }), /R2_BUCKET_INVALID/);
  assert.throws(() => createR2VideoDelivery({ ...base, ttlSeconds: 10 }), /R2_PLAYBACK_URL_TTL_INVALID/);
  assert.throws(() => createR2VideoDelivery({ ...base, ttlSeconds: 8 * 24 * 3600 }), /R2_PLAYBACK_URL_TTL_INVALID/);
  assert.throws(() => createR2VideoDelivery({ ...base, endpoint: 'http://r2.example.com' }), /R2_ENDPOINT_INVALID/);
  assert.throws(() => createR2VideoDelivery({ ...base, endpoint: 'https://r2.example.com/prefix' }), /R2_ENDPOINT_INVALID/);
  assert.doesNotThrow(() => createR2VideoDelivery({ ...base, endpoint: 'http://localhost:9000' }));
});

test('publishFile envia PUT assinado com hash do conteúdo e falha em status de erro', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-test-'));
  try {
    const file = join(dir, 'segment.ts');
    await writeFile(file, Buffer.from('segment-bytes'));
    const calls: Parameters<R2Fetch>[] = [];
    const fetcher: R2Fetch = async (url, init) => { calls.push([url, init]); return { ok: true, status: 200, async text() { return ''; } }; };
    const result = await createR2VideoDelivery({ ...base, fetcher }).publishFile('video-courses/v1/hls/720p/segment-0000.ts', file, 'video/mp2t');
    assert.deepEqual(result, { bytes: 13 });
    const [url, init] = calls[0]!;
    assert.equal(url, `https://${ACCOUNT}.r2.cloudflarestorage.com/videos-test/video-courses/v1/hls/720p/segment-0000.ts`);
    assert.equal(init.method, 'PUT');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['x-amz-content-sha256'], createHash('sha256').update('segment-bytes').digest('hex'));
    assert.equal(init.headers['content-type'], 'video/mp2t');
    assert.match(init.headers.authorization!, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(init.headers).includes('secret-test'), 'segredo nunca vai no cabeçalho');

    const failing: R2Fetch = async () => ({ ok: false, status: 403, async text() { return 'denied'; } });
    await assert.rejects(createR2VideoDelivery({ ...base, fetcher: failing }).publishFile('k/a.ts', file, 'video/mp2t'), /R2_PUBLISH_FAILED:403/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('configuração por ambiente: ausente = proxy, parcial = erro explícito, conta precisa ser válida', () => {
  assert.equal(createR2VideoDeliveryFromEnv({}), null);
  assert.throws(() => createR2VideoDeliveryFromEnv({ R2_ACCOUNT_ID: ACCOUNT, R2_VIDEOS_BUCKET: 'videos-test' }), /R2_NOT_CONFIGURED:R2_ACCESS_KEY_ID,R2_SECRET_ACCESS_KEY/);
  const env = { R2_ACCOUNT_ID: ACCOUNT, R2_VIDEOS_BUCKET: 'videos-test', R2_ACCESS_KEY_ID: 'AKIDTEST', R2_SECRET_ACCESS_KEY: 'secret-test' };
  assert.equal(createR2VideoDeliveryFromEnv(env)?.bucket, 'videos-test');
  assert.throws(() => createR2VideoDeliveryFromEnv({ ...env, R2_ACCOUNT_ID: 'not-an-account' }), /R2_ACCOUNT_ID_INVALID/);
  assert.match(createR2VideoDeliveryFromEnv({ ...env, R2_PLAYBACK_URL_TTL_SECONDS: '900' })!.presignGet('k/a.ts', fixedNow), /X-Amz-Expires=900/);
});

test('hasObject usa HEAD assinado: 200 = existe, 404 = não existe, outro erro propaga', async () => {
  const statuses = [200, 404, 500];
  const calls: Parameters<R2Fetch>[] = [];
  const fetcher: R2Fetch = async (url, init) => { calls.push([url, init]); const status = statuses.shift()!; return { ok: status < 300, status, async text() { return ''; } }; };
  const delivery = createR2VideoDelivery({ ...base, fetcher });
  assert.equal(await delivery.hasObject('k/a.ts'), true);
  assert.equal(await delivery.hasObject('k/a.ts'), false);
  await assert.rejects(delivery.hasObject('k/a.ts'), /R2_HEAD_FAILED:500/);
  assert.equal(calls[0]![1].method, 'HEAD');
  assert.match(calls[0]![0], /X-Amz-Expires=300/);
  assert.notEqual(new URL(calls[0]![0]).searchParams.get('X-Amz-Signature'), new URL(delivery.presignGet('k/a.ts')).searchParams.get('X-Amz-Signature'));
});
