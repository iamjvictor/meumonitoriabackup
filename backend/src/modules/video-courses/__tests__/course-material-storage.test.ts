import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createGoogleCourseMaterialStorage } from '../storage/course-material-storage.js';

test('GCS configuration errors are explicit when no bucket is configured', async () => {
  const storage = createGoogleCourseMaterialStorage({});
  await assert.rejects(storage.upload('video-courses/x/materials/x.pdf', Buffer.from('%PDF-1.4'), 'application/pdf'), /COURSE_MATERIALS_STORAGE_NOT_CONFIGURED/);
});

test('uploads, downloads, and removes a private course material in the isolated GCS emulator', { skip: !process.env.STORAGE_EMULATOR_HOST }, async () => {
  const storage = createGoogleCourseMaterialStorage(process.env);
  const objectKey = `video-courses/test/materials/${randomUUID()}.pdf`;
  const contents = Buffer.from('%PDF-1.4\nsynthetic fixture');
  await storage.upload(objectKey, contents, 'application/pdf');
  assert.deepEqual(await storage.download(objectKey), contents);
  await storage.delete(objectKey);
  await assert.rejects(storage.download(objectKey));
});
