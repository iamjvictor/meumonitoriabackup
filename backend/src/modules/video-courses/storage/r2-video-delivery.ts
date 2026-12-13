/**
 * Entrega das videoaulas pelo Cloudflare R2 (API S3, região "auto", sem custo de saída).
 * - publish: grava a saída HLS no bucket R2 (PUT assinado com SigV4, payload não assinado).
 * - presignGet: URL de leitura assinada e com validade, usada nos segmentos da playlist servida pela API.
 * As playlists continuam na API autenticada; só os segmentos (o grosso dos bytes) saem direto do R2.
 * Sem R2_* configurado, createR2VideoDeliveryFromEnv devolve null e o vídeo segue pelo proxy do GCS.
 */
import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export type R2Env = Record<string, string | undefined>;
export type R2Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer; redirect: 'error' }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface VideoDelivery {
  readonly provider: 'r2';
  readonly bucket: string;
  presignGet(objectKey: string, now?: Date): string;
  /** HEAD assinado: true se o objeto já existe no bucket (usado pela sincronização idempotente). */
  hasObject(objectKey: string): Promise<boolean>;
  publishFile(objectKey: string, sourcePath: string, contentType: string): Promise<{ bytes: number }>;
}

const REGION = 'auto';
const DEFAULT_TTL_SECONDS = 60 * 60; // 1 h: o player renova pela playlist da variante (nova URL assinada a cada leitura)
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60; // limite do SigV4

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value, 'utf8').digest();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

function validKey(key: string) {
  return Boolean(key) && key.length <= 512 && !key.startsWith('/') && /^[A-Za-z0-9._/-]+$/.test(key)
    && !key.split('/').some((part) => !part || part === '.' || part === '..');
}

function signingKey(secret: string, date: string) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, date), REGION), 's3'), 'aws4_request');
}

export function createR2VideoDelivery(config: {
  accountId?: string; endpoint?: string; bucket: string; accessKeyId: string; secretAccessKey: string;
  ttlSeconds?: number; fetcher?: R2Fetch;
}): VideoDelivery {
  const endpoint = new URL(config.endpoint ?? `https://${config.accountId}.r2.cloudflarestorage.com`);
  const local = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if ((endpoint.protocol !== 'https:' && !local) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new Error('R2_ENDPOINT_INVALID');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucket)) throw new Error('R2_BUCKET_INVALID');
  const ttl = config.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > MAX_TTL_SECONDS) throw new Error('R2_PLAYBACK_URL_TTL_INVALID');
  const fetcher: R2Fetch = config.fetcher ?? ((url, init) => fetch(url, { ...init, body: init.body ? new Uint8Array(init.body) : undefined }));

  const objectPath = (key: string) => {
    if (!validKey(key)) throw new Error('R2_OBJECT_KEY_INVALID');
    return `/${encode(config.bucket)}/${key.split('/').map(encode).join('/')}`;
  };
  const stamp = (now: Date) => {
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    return { amzDate, date: amzDate.slice(0, 8) };
  };

  function presign(method: 'GET' | 'HEAD', objectKey: string, now: Date, expires: number) {
    const path = objectPath(objectKey);
    const { amzDate, date } = stamp(now);
    const scope = `${date}/${REGION}/s3/aws4_request`;
    const query: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${config.accessKeyId}/${scope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(expires)],
      ['X-Amz-SignedHeaders', 'host'],
    ];
    const canonicalQuery = query.map(([key, value]) => `${encode(key)}=${encode(value)}`).sort().join('&');
    const canonicalRequest = `${method}\n${path}\n${canonicalQuery}\nhost:${endpoint.host}\n\nhost\nUNSIGNED-PAYLOAD`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonicalRequest)}`;
    const signature = createHmac('sha256', signingKey(config.secretAccessKey, date)).update(stringToSign).digest('hex');
    return `${endpoint.protocol}//${endpoint.host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
  }

  return {
    provider: 'r2',
    bucket: config.bucket,
    presignGet(objectKey, now = new Date()) {
      return presign('GET', objectKey, now, ttl);
    },
    async hasObject(objectKey) {
      const response = await fetcher(presign('HEAD', objectKey, new Date(), 300), { method: 'HEAD', headers: {}, redirect: 'error' });
      if (response.status === 404) return false;
      if (!response.ok) throw new Error(`R2_HEAD_FAILED:${response.status}`);
      return true;
    },
    async publishFile(objectKey, sourcePath, contentType) {
      const path = objectPath(objectKey);
      const body = await readFile(sourcePath);
      const { amzDate, date } = stamp(new Date());
      const scope = `${date}/${REGION}/s3/aws4_request`;
      const payloadHash = sha256(body);
      const headers: Record<string, string> = {
        'cache-control': 'private, max-age=86400',
        'content-type': contentType,
        host: endpoint.host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
      };
      const signed = Object.keys(headers).sort();
      const canonicalHeaders = signed.map((name) => `${name}:${headers[name]!.trim()}\n`).join('');
      const canonicalRequest = `PUT\n${path}\n\n${canonicalHeaders}\n${signed.join(';')}\n${payloadHash}`;
      const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonicalRequest)}`;
      const signature = createHmac('sha256', signingKey(config.secretAccessKey, date)).update(stringToSign).digest('hex');
      const { host: _host, ...sent } = headers;
      const response = await fetcher(`${endpoint.protocol}//${endpoint.host}${path}`, {
        method: 'PUT', redirect: 'error', body,
        headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` },
      });
      if (!response.ok) throw new Error(`R2_PUBLISH_FAILED:${response.status}`);
      return { bytes: body.length };
    },
  };
}

/**
 * Configuração: R2_ACCOUNT_ID, R2_VIDEOS_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY e, opcional,
 * R2_PLAYBACK_URL_TTL_SECONDS. Tudo ausente = entrega pelo proxy (null); configuração parcial é erro.
 */
export function createR2VideoDeliveryFromEnv(env: R2Env = process.env, fetcher?: R2Fetch): VideoDelivery | null {
  const names = ['R2_ACCOUNT_ID', 'R2_VIDEOS_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'] as const;
  const values = names.map((name) => env[name]?.trim() || '');
  if (values.every((value) => !value)) return null;
  const missing = names.filter((_name, index) => !values[index]);
  if (missing.length) throw new Error(`R2_NOT_CONFIGURED:${missing.join(',')}`);
  const [accountId, bucket, accessKeyId, secretAccessKey] = values as [string, string, string, string];
  if (!/^[a-f0-9]{32}$/.test(accountId)) throw new Error('R2_ACCOUNT_ID_INVALID');
  const ttlRaw = env.R2_PLAYBACK_URL_TTL_SECONDS?.trim();
  return createR2VideoDelivery({
    accountId, bucket, accessKeyId, secretAccessKey, fetcher,
    ...(env.R2_ENDPOINT?.trim() ? { endpoint: env.R2_ENDPOINT.trim() } : {}),
    ...(ttlRaw ? { ttlSeconds: Number(ttlRaw) } : {}),
  });
}
