import { Storage } from '@google-cloud/storage';
import { OAuth2Client } from 'google-auth-library';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';

export type CourseVideoStorageEnv = Record<string, string | undefined>;
export type CourseVideoObjectMetadata = { sizeBytes: number; contentType: string | null; etag: string | null };

export interface CourseVideoStorage {
  createResumableUpload(objectKey: string, contentType: string, origin?: string): Promise<string>;
  getMetadata(objectKey: string): Promise<CourseVideoObjectMetadata>;
  delete(objectKey: string): Promise<void>;
  readStream(objectKey: string): Readable;
  downloadToFile(objectKey: string, destination: string): Promise<void>;
  uploadFromFile(objectKey: string, sourcePath: string, contentType: string): Promise<void>;
  uploadBuffer(objectKey: string, contents: Buffer, contentType: string): Promise<void>;
  createSignedReadUrl(objectKey: string, expiresAt: Date): Promise<string>;
}

function validKey(key: string) {
  return Boolean(key) && !key.startsWith('/') && !key.split('/').some((part) => part === '.' || part === '..');
}

function localEmulatorAuth() {
  const auth = new OAuth2Client();
  auth.setCredentials({ access_token: 'fake-gcs-emulator-only', expiry_date: Date.now() + 60 * 60_000 });
  return auth;
}

function validateEmulatorEndpoint(endpoint: string) {
  let url: URL;
  try { url = new URL(endpoint); }
  catch { throw new Error('COURSE_VIDEO_STORAGE_ENDPOINT_INVALID'); }
  const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', 'mmia-cursos-e2e-gcs']);
  if (url.protocol !== 'http:' || !allowedHosts.has(url.hostname) || url.username || url.password) {
    throw new Error('COURSE_VIDEO_STORAGE_ENDPOINT_INVALID');
  }
}

export function createCourseVideoGcsStorage(env: CourseVideoStorageEnv = process.env): CourseVideoStorage {
  let instance: Storage | undefined;
  function bucket() {
    const bucketName = env.COURSE_VIDEOS_GCS_BUCKET?.trim();
    if (!bucketName) throw new Error('COURSE_VIDEO_STORAGE_NOT_CONFIGURED:COURSE_VIDEOS_GCS_BUCKET');
    if (!instance) {
      const emulatorEndpoint = env.STORAGE_EMULATOR_HOST?.trim();
      if (emulatorEndpoint) validateEmulatorEndpoint(emulatorEndpoint);
      instance = new Storage({
        ...(env.GOOGLE_CLOUD_PROJECT ? { projectId: env.GOOGLE_CLOUD_PROJECT } : {}),
        ...(emulatorEndpoint ? { apiEndpoint: emulatorEndpoint, authClient: localEmulatorAuth(), useAuthWithCustomEndpoint: true } : {}),
      });
    }
    return instance.bucket(bucketName);
  }
  function file(key: string) {
    if (!validKey(key)) throw new Error('COURSE_VIDEO_STORAGE_KEY_INVALID');
    return bucket().file(key);
  }

  return {
    async createResumableUpload(key, contentType, origin) {
      const [url] = await file(key).createResumableUpload({
        ...(origin ? { origin } : {}),
        metadata: { contentType, cacheControl: 'private, no-store' },
      });
      return url;
    },
    async getMetadata(key) {
      const [metadata] = await file(key).getMetadata();
      const sizeBytes = Number(metadata.size);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) throw new Error('COURSE_VIDEO_OBJECT_INVALID_SIZE');
      return {
        sizeBytes,
        contentType: typeof metadata.contentType === 'string' ? metadata.contentType : null,
        etag: typeof metadata.etag === 'string' ? metadata.etag : null,
      };
    },
    async delete(key) { await file(key).delete({ ignoreNotFound: true }); },
    readStream(key) { return file(key).createReadStream(); },
    async downloadToFile(key, destination) {
      await pipeline(file(key).createReadStream(), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    },
    async uploadBuffer(key, contents, contentType) {
      await file(key).save(contents, { resumable: false, validation: 'crc32c', metadata: { contentType, cacheControl: 'private, no-store' } });
    },
    async createSignedReadUrl(key, expiresAt) {
      const target = file(key);
      const emulatorEndpoint = env.STORAGE_EMULATOR_HOST?.trim();
      if (emulatorEndpoint) return `${emulatorEndpoint.replace(/\/$/, '')}/download/storage/v1/b/${encodeURIComponent(target.bucket.name)}/o/${encodeURIComponent(key)}?alt=media`;
      const [url] = await target.getSignedUrl({ version: 'v4', action: 'read', expires: expiresAt });
      return url;
    },
    async uploadFromFile(key, sourcePath, contentType) {
      await pipeline(createReadStream(sourcePath), file(key).createWriteStream({
        resumable: true,
        metadata: { contentType, cacheControl: 'private, no-store' },
      }));
    },
  };
}
