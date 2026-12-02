import { Storage } from '@google-cloud/storage';

export interface CourseMaterialStorage {
  upload(objectKey: string, contents: Buffer, contentType: string): Promise<void>;
  delete(objectKey: string): Promise<void>;
  download(objectKey: string): Promise<Buffer>;
}

type StorageEnvironment = Record<string, string | undefined>;

function invalidObjectKey(objectKey: string): boolean {
  return !objectKey || objectKey.startsWith('/') || objectKey.split('/').some((part) => part === '..' || part === '.');
}

export function createGoogleCourseMaterialStorage(env: StorageEnvironment = process.env): CourseMaterialStorage {
  let storage: Storage | undefined;

  function bucket() {
    const bucketName = env.COURSE_MATERIALS_GCS_BUCKET?.trim();
    if (!bucketName) throw new Error('COURSE_MATERIALS_STORAGE_NOT_CONFIGURED:COURSE_MATERIALS_GCS_BUCKET');
    if (!storage) {
      storage = new Storage({
        ...(env.GOOGLE_CLOUD_PROJECT ? { projectId: env.GOOGLE_CLOUD_PROJECT } : {}),
        ...(env.STORAGE_EMULATOR_HOST ? { apiEndpoint: env.STORAGE_EMULATOR_HOST } : {}),
      });
    }
    return storage.bucket(bucketName);
  }

  return {
    async upload(objectKey, contents, contentType) {
      if (invalidObjectKey(objectKey)) throw new Error('COURSE_MATERIAL_STORAGE_KEY_INVALID');
      await bucket().file(objectKey).save(contents, {
        resumable: false,
        validation: 'crc32c',
        metadata: { contentType, cacheControl: 'private, no-store' },
      });
    },
    async delete(objectKey) {
      if (invalidObjectKey(objectKey)) throw new Error('COURSE_MATERIAL_STORAGE_KEY_INVALID');
      await bucket().file(objectKey).delete({ ignoreNotFound: true });
    },
    async download(objectKey) {
      if (invalidObjectKey(objectKey)) throw new Error('COURSE_MATERIAL_STORAGE_KEY_INVALID');
      const [contents] = await bucket().file(objectKey).download();
      return contents;
    },
  };
}
