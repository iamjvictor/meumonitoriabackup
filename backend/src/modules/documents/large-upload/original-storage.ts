import { Storage } from '@google-cloud/storage';
import { OAuth2Client } from 'google-auth-library';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

/** Referência imutável do original no GCS: o objeto é gravado uma vez e lido sempre por esta geração. */
export type OriginalObjectMetadata = {
  bucket: string;
  key: string;
  generation: string;
  sizeBytes: number;
  contentType: string | null;
  crc32c: string | null;
  createdAt: Date | null;
  customMetadata: Record<string, string>;
};

export interface DocumentOriginalStorage {
  readonly bucket: string;
  /** Cria a sessão retomável. Falha se o objeto já existir (ifGenerationMatch=0): o original nunca é sobrescrito. */
  createResumableSession(key: string, contentType: string, origin?: string): Promise<string>;
  getMetadata(key: string): Promise<OriginalObjectMetadata | null>;
  readRange(key: string, generation: string, start: number, endInclusive: number): Promise<Buffer>;
  readStream(key: string, generation: string): Readable;
  /** Só remove se a geração ainda for a informada, para nunca apagar um objeto trocado depois. */
  deleteGeneration(key: string, generation: string): Promise<void>;
  deleteKeys(keys: string[]): Promise<void>;
  patchMetadata(key: string, generation: string, metadata: Record<string, string>): Promise<void>;
  list(prefix: string): AsyncIterable<Pick<OriginalObjectMetadata, 'key' | 'generation' | 'sizeBytes' | 'createdAt'>>;
  downloadToFile(key: string, generation: string, destination: string): Promise<void>;
  uploadFromFile(key: string, sourcePath: string, contentType: string, metadata?: Record<string, string>): Promise<void>;
}

export function isSafeObjectKey(key: string) {
  return Boolean(key) && key.length <= 900 && !key.startsWith('/') && !key.split('/').some((part) => part === '' || part === '.' || part === '..') && !/[\u0000-\u001f]/.test(key);
}

function emulatorAuth() {
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: 'fake-gcs-emulator-only', expiry_date: Date.now() + 60 * 60_000 });
  return auth;
}

function validateEmulatorEndpoint(endpoint: string) {
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error('DOCUMENT_ORIGINALS_ENDPOINT_INVALID'); }
  const allowed = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (url.protocol !== 'http:' || !allowed.has(url.hostname) || url.username || url.password) throw new Error('DOCUMENT_ORIGINALS_ENDPOINT_INVALID');
}

export function createGcsDocumentOriginalStorage(env: Record<string, string | undefined> = process.env): DocumentOriginalStorage {
  const bucketName = env.DOCUMENT_ORIGINALS_BUCKET?.trim();
  if (!bucketName) throw new Error('DOCUMENT_ORIGINALS_NOT_CONFIGURED:DOCUMENT_ORIGINALS_BUCKET');
  let instance: Storage | undefined;
  const bucket = () => {
    if (!instance) {
      const emulator = env.STORAGE_EMULATOR_HOST?.trim();
      if (emulator) validateEmulatorEndpoint(emulator);
      instance = new Storage({
        ...(env.GOOGLE_CLOUD_PROJECT ? { projectId: env.GOOGLE_CLOUD_PROJECT } : emulator ? { projectId: 'local-emulator' } : {}),
        ...(emulator ? { apiEndpoint: emulator, authClient: emulatorAuth(), useAuthWithCustomEndpoint: true } : {}),
      });
    }
    return instance.bucket(bucketName);
  };
  const file = (key: string, generation?: string) => {
    if (!isSafeObjectKey(key)) throw new Error('DOCUMENT_ORIGINALS_KEY_INVALID');
    return bucket().file(key, generation ? { generation } : undefined);
  };
  const toMetadata = (key: string, raw: Record<string, unknown>): OriginalObjectMetadata | null => {
    const sizeBytes = Number(raw.size);
    const generation = raw.generation === undefined ? null : String(raw.generation);
    if (!generation || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return null;
    const created = typeof raw.timeCreated === 'string' ? new Date(raw.timeCreated) : null;
    const custom = raw.metadata && typeof raw.metadata === 'object' ? Object.fromEntries(Object.entries(raw.metadata as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : {};
    return { bucket: bucketName, key, generation, sizeBytes, contentType: typeof raw.contentType === 'string' ? raw.contentType : null, crc32c: typeof raw.crc32c === 'string' ? raw.crc32c : null, createdAt: created && !Number.isNaN(created.getTime()) ? created : null, customMetadata: custom };
  };
  const notFound = (error: unknown) => (error as { code?: number } | null)?.code === 404;

  return {
    bucket: bucketName,
    async createResumableSession(key, contentType, origin) {
      const [url] = await file(key).createResumableUpload({
        ...(origin ? { origin } : {}),
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType, cacheControl: 'private, no-store' },
      });
      return url;
    },
    async getMetadata(key) {
      try { const [raw] = await file(key).getMetadata(); return toMetadata(key, raw as Record<string, unknown>); } catch (error) { if (notFound(error)) return null; throw error; }
    },
    async readRange(key, generation, start, endInclusive) {
      const chunks: Buffer[] = [];
      for await (const chunk of file(key, generation).createReadStream({ start, end: endInclusive, validation: false })) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return Buffer.concat(chunks);
    },
    readStream(key, generation) { return file(key, generation).createReadStream({ validation: 'crc32c' }); },
    async deleteGeneration(key, generation) { await file(key, generation).delete({ ignoreNotFound: true }); },
    async deleteKeys(keys) { for (const key of keys) await file(key).delete({ ignoreNotFound: true }); },
    async patchMetadata(key, generation, metadata) { await file(key, generation).setMetadata({ metadata }); },
    async *list(prefix) {
      let pageToken: string | undefined;
      do {
        const [files, next] = await bucket().getFiles({ prefix, autoPaginate: false, maxResults: 500, ...(pageToken ? { pageToken } : {}) }) as unknown as [Array<{ name: string; metadata: Record<string, unknown> }>, { pageToken?: string } | null];
        for (const item of files) {
          const meta = toMetadata(item.name, item.metadata);
          if (meta) yield { key: meta.key, generation: meta.generation, sizeBytes: meta.sizeBytes, createdAt: meta.createdAt };
        }
        pageToken = next?.pageToken;
      } while (pageToken);
    },
    async downloadToFile(key, generation, destination) {
      await pipeline(file(key, generation).createReadStream({ validation: 'crc32c' }), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    },
    async uploadFromFile(key, sourcePath, contentType, metadata) {
      await pipeline(createReadStream(sourcePath), file(key).createWriteStream({ resumable: true, metadata: { contentType, cacheControl: 'private, no-store', ...(metadata ? { metadata } : {}) } }));
    },
  };
}
