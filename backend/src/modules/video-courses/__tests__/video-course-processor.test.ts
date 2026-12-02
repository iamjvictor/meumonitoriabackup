import assert from 'node:assert/strict';
import test from 'node:test';
import { requestVideoProcessing } from '../services/video-course-processor.js';

const env = {
  VIDEO_COURSES_PROCESSOR_URL: 'https://processor.example.test',
  VIDEO_COURSES_PROCESSOR_TOKEN: 'processor-token',
  COURSE_VIDEOS_GCS_BUCKET: 'mmia-videoaulas-teste',
};

test('processor configuration is explicit and does not pretend a job started', async () => {
  let calls = 0;
  await assert.rejects(() => requestVideoProcessing({ env: {}, videoId: 'video-1', idempotencyKey: 'request-1', sourceKey: 'source.mp4', fetcher: async () => { calls += 1; return new Response(); } }), /VIDEO_PROCESSOR_NOT_CONFIGURED/);
  assert.equal(calls, 0);
});

test('processing submission uses stable video idempotency and accepts only its output prefix', async () => {
  let request: Request | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    request = new Request(input, init);
    return Response.json({ status: 'PROCESSING', jobId: 'processor-job-1' }, { status: 202 });
  };
  const result = await requestVideoProcessing({ env, videoId: 'video-1', idempotencyKey: 'request-1', sourceKey: 'video-courses/video-1/source', fetcher });
  assert.deepEqual(result, { status: 'PROCESSING', providerJobId: 'processor-job-1' });
  assert.equal(request?.headers.get('idempotency-key'), 'request-1');
  const payload = await request?.json() as { source: { provider: string; bucket: string; key: string }; output: { provider: string; bucket: string }; outputPrefix: string };
  assert.equal(payload.source.key, 'video-courses/video-1/source');
  assert.equal(payload.source.provider, 'gcs');
  assert.equal(payload.source.bucket, 'mmia-videoaulas-teste');
  assert.equal(payload.output.provider, 'gcs');
  assert.equal(payload.output.bucket, 'mmia-videoaulas-teste');
  assert.equal(payload.outputPrefix, 'video-courses/video-1/hls/');

  await assert.rejects(() => requestVideoProcessing({ env, videoId: 'video-1', idempotencyKey: 'request-1', sourceKey: 'source', fetcher: async () => Response.json({ status: 'READY', outputKey: 'other-course/hls/index.m3u8', durationSeconds: 20 }) }), /VIDEO_PROCESSOR_INVALID_RESPONSE/);
});
