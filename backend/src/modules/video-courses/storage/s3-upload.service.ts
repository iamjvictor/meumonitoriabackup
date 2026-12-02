import { createHash, createHmac } from 'node:crypto';

export type VideoStorageEnv = Record<string, string | undefined>;
export type PresignedVideoUpload = { method: 'PUT'; url: string; headers: Record<string, string>; expiresAt: string };

function required(env: VideoStorageEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`VIDEO_STORAGE_NOT_CONFIGURED:${key}`);
  return value;
}

function hmac(key: Buffer | string, value: string, encoding?: 'hex'): Buffer | string {
  const result = createHmac('sha256', key).update(value, 'utf8');
  return encoding ? result.digest(encoding) : result.digest();
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

function s3ObjectUrl(env: VideoStorageEnv, objectKey: string) {
  const region = required(env, 'AWS_REGION');
  const bucket = required(env, 'VIDEO_COURSES_S3_BUCKET');
  const customEndpoint = env.VIDEO_COURSES_S3_ENDPOINT?.trim();
  const endpoint = customEndpoint ? new URL(customEndpoint) : new URL(`https://${bucket}.s3.${region}.amazonaws.com`);
  if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(endpoint.hostname))) throw new Error('VIDEO_STORAGE_ENDPOINT_MUST_USE_HTTPS');
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('VIDEO_STORAGE_ENDPOINT_INVALID');
  const key = objectKey.split('/').map(encode).join('/');
  const path = customEndpoint ? `${endpoint.pathname.replace(/\/$/, '')}/${encode(bucket)}/${key}` : `/${key}`;
  return { endpoint, url: new URL(`${endpoint.protocol}//${endpoint.host}${path}`), region };
}

export function createPresignedVideoUpload(input: {
  env?: VideoStorageEnv;
  objectKey: string;
  contentType: string;
  now?: Date;
}): PresignedVideoUpload {
  const env = input.env ?? process.env;
  const region = required(env, 'AWS_REGION');
  const accessKey = required(env, 'AWS_ACCESS_KEY_ID');
  const secretKey = required(env, 'AWS_SECRET_ACCESS_KEY');
  const { endpoint, url: objectUrl } = s3ObjectUrl(env, input.objectKey);
  const path = objectUrl.pathname;
  const host = endpoint.host;
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const query: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', '900'],
    ['X-Amz-SignedHeaders', 'content-type;host'],
  ];
  const canonicalQuery = query.map(([key, value]) => [encode(key), encode(value)] as const)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('&');
  const canonicalHeaders = `content-type:${input.contentType.trim().toLowerCase()}\nhost:${host}\n`;
  const canonicalRequest = `PUT\n${path}\n${canonicalQuery}\n${canonicalHeaders}\ncontent-type;host\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonicalRequest)}`;
  const dateKey = hmac(`AWS4${secretKey}`, date) as Buffer;
  const regionKey = hmac(dateKey, region) as Buffer;
  const serviceKey = hmac(regionKey, 's3') as Buffer;
  const signingKey = hmac(serviceKey, 'aws4_request') as Buffer;
  const signature = hmac(signingKey, stringToSign, 'hex') as string;
  const url = new URL(`${endpoint.protocol}//${host}${path}`);
  for (const [key, value] of query) url.searchParams.set(key, value);
  url.searchParams.set('X-Amz-Signature', signature);
  return { method: 'PUT', url: url.toString(), headers: { 'Content-Type': input.contentType }, expiresAt: new Date(now.getTime() + 900_000).toISOString() };
}

export function createPresignedVideoReadUrl(input: { env?: VideoStorageEnv; objectKey: string; now?: Date }): string {
  const env = input.env ?? process.env;
  const region = required(env, 'AWS_REGION');
  const accessKey = required(env, 'AWS_ACCESS_KEY_ID');
  const secretKey = required(env, 'AWS_SECRET_ACCESS_KEY');
  const { endpoint, url } = s3ObjectUrl(env, input.objectKey);
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const query: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', '900'],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const canonicalQuery = query.map(([key, value]) => [encode(key), encode(value)] as const)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('&');
  const canonicalRequest = `GET\n${url.pathname}\n${canonicalQuery}\nhost:${endpoint.host}\n\nhost\nUNSIGNED-PAYLOAD`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonicalRequest)}`;
  const dateKey = hmac(`AWS4${secretKey}`, date) as Buffer;
  const regionKey = hmac(dateKey, region) as Buffer;
  const serviceKey = hmac(regionKey, 's3') as Buffer;
  const signingKey = hmac(serviceKey, 'aws4_request') as Buffer;
  const signature = hmac(signingKey, stringToSign, 'hex') as string;
  for (const [key, value] of query) url.searchParams.set(key, value);
  url.searchParams.set('X-Amz-Signature', signature);
  return url.toString();
}

export async function fetchPrivateVideoObject(input: {
  env?: VideoStorageEnv;
  objectKey: string;
  fetcher?: typeof fetch;
  now?: Date;
}): Promise<Response> {
  const url = createPresignedVideoReadUrl(input);
  const response = await (input.fetcher ?? fetch)(url, { method: 'GET', redirect: 'error' });
  if (!response.ok) throw new Error(`VIDEO_PLAYBACK_OBJECT_UNAVAILABLE:${response.status}`);
  return response;
}

export async function verifyUploadedVideo(input: {
  env?: VideoStorageEnv;
  objectKey: string;
  fetcher?: typeof fetch;
  now?: Date;
}): Promise<{ sizeBytes: number; etag: string | null; contentType: string | null }> {
  const env = input.env ?? process.env;
  const region = required(env, 'AWS_REGION');
  const accessKey = required(env, 'AWS_ACCESS_KEY_ID');
  const secretKey = required(env, 'AWS_SECRET_ACCESS_KEY');
  const { url, region: objectRegion } = s3ObjectUrl(env, input.objectKey);
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${region}/s3/aws4_request`;
  const payloadHash = sha256('');
  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = `HEAD\n${url.pathname}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${date}/${objectRegion}/s3/aws4_request\n${sha256(canonicalRequest)}`;
  const dateKey = hmac(`AWS4${secretKey}`, date) as Buffer;
  const regionKey = hmac(dateKey, objectRegion) as Buffer;
  const serviceKey = hmac(regionKey, 's3') as Buffer;
  const signingKey = hmac(serviceKey, 'aws4_request') as Buffer;
  const signature = hmac(signingKey, stringToSign, 'hex') as string;
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const response = await (input.fetcher ?? fetch)(url, { method: 'HEAD', headers: {
    Authorization: authorization,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  }, redirect: 'error' });
  if (!response.ok) throw new Error(`VIDEO_UPLOAD_OBJECT_NOT_FOUND:${response.status}`);
  const sizeBytes = Number(response.headers.get('content-length'));
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error('VIDEO_UPLOAD_OBJECT_INVALID_SIZE');
  return { sizeBytes, etag: response.headers.get('etag'), contentType: response.headers.get('content-type') };
}

