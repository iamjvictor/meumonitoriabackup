import assert from 'node:assert/strict';
import test from 'node:test';
import { createPresignedVideoUpload, verifyUploadedVideo } from '../storage/s3-upload.service.js';

const configured = {
  AWS_REGION: 'sa-east-1',
  AWS_ACCESS_KEY_ID: 'test-access',
  AWS_SECRET_ACCESS_KEY: 'test-secret',
  VIDEO_COURSES_S3_BUCKET: 'private-course-videos',
};

test('fails explicitly when S3 credentials are absent', () => {
  assert.throws(() => createPresignedVideoUpload({ env: {}, objectKey: 'courses/a/video.mp4', contentType: 'video/mp4' }), /VIDEO_STORAGE_NOT_CONFIGURED/);
});

test('completion verification uses authenticated HEAD and trusts object metadata rather than a client claim', async () => {
  let request: Request | undefined;
  const result = await verifyUploadedVideo({
    env: configured,
    objectKey: 'video-courses/v1/source',
    now: new Date('2026-11-26T12:00:00Z'),
    fetcher: async (input, init) => {
      request = new Request(input, init);
      return new Response(null, { status: 200, headers: { 'content-length': '4096', 'content-type': 'video/mp4', etag: 'etag-1' } });
    },
  });
  assert.equal(request?.method, 'HEAD');
  assert.match(request?.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 /);
  assert.deepEqual(result, { sizeBytes: 4096, contentType: 'video/mp4', etag: 'etag-1' });
});

test('creates a short-lived private S3 PUT URL bound to content type and object key', () => {
  const result = createPresignedVideoUpload({ env: configured, objectKey: 'courses/a/video 1.mp4', contentType: 'video/mp4', now: new Date('2026-11-26T12:00:00Z') });
  const url = new URL(result.url);
  assert.equal(result.method, 'PUT');
  assert.equal(result.headers['Content-Type'], 'video/mp4');
  assert.match(url.hostname, /private-course-videos\.s3\.sa-east-1\.amazonaws\.com/);
  assert.equal(url.pathname, '/courses/a/video%201.mp4');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '900');
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host');
  assert.ok(url.searchParams.get('X-Amz-Signature'));
});
