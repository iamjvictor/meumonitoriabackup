import assert from 'node:assert/strict';
import test from 'node:test';
import { VideoCourseProcessingWorker } from '../services/video-course-processing-worker.js';

const job = { id: 'job-1', videoId: 'video-1', idempotencyKey: 'persisted-key-1', storageKey: 'video-courses/video-1/source', providerJobId: null, attempts: 1, lessonId: 'lesson-1' };

function fakeDb(onQuery: (query: string) => unknown[]) {
  const updates: Array<{ model: string; args: any }> = [];
  const tx = {
    videoCourseProcessingJob: { async update(args: any) { updates.push({ model: 'job', args }); } },
    videoCourseVideo: { async update(args: any) { updates.push({ model: 'video', args }); } },
    videoCourseLesson: { async update(args: any) { updates.push({ model: 'lesson', args }); } },
  };
  const db = {
    async $queryRaw(strings: TemplateStringsArray) { return onQuery(strings.join('?')); },
    async $transaction(callback: (client: typeof tx) => Promise<unknown>) { return callback(tx); },
    videoCourseProcessingJob: { async findMany() { return []; } },
  };
  return { db, updates };
}

test('worker claims with database locking and marks missing processor config as failed, never ready', async () => {
  let query = '';
  const { db, updates } = fakeDb((sql) => { query = sql; return [job]; });
  const worker = new VideoCourseProcessingWorker(db as never, {});
  assert.equal(await worker.runOnce(), true);
  assert.match(query, /FOR UPDATE SKIP LOCKED/);
  assert.match(query, /locked_at < NOW\(\) - INTERVAL '5 minutes'/);
  assert.equal(updates.find((item) => item.model === 'job')?.args.data.status, 'FAILED');
  assert.equal(updates.find((item) => item.model === 'video')?.args.data.processingStatus, 'FAILED');
  assert.ok(updates.every((item) => item.args.data.processingStatus !== 'READY'));
});

test('worker submits jobs idempotently and persists processor IDs for restartable polling', async () => {
  let request: Request | undefined;
  const { db, updates } = fakeDb(() => [job]);
  const worker = new VideoCourseProcessingWorker(db as never, {
    VIDEO_COURSES_PROCESSOR_URL: 'https://processor.example.test',
    VIDEO_COURSES_PROCESSOR_TOKEN: 'token',
    COURSE_VIDEOS_GCS_BUCKET: 'mmia-videoaulas-teste',
  }, async (input, init) => {
    request = new Request(input, init);
    return Response.json({ status: 'PROCESSING', jobId: 'remote-1' }, { status: 202 });
  }, () => new Date('2026-11-26T12:00:00Z'));
  assert.equal(await worker.runOnce(), true);
  assert.equal(request?.headers.get('idempotency-key'), 'persisted-key-1');
  assert.equal(updates.find((item) => item.model === 'job')?.args.data.providerJobId, 'remote-1');
  assert.equal(updates.find((item) => item.model === 'video')?.args.data.processingStatus, 'PROCESSING');
  assert.ok(updates.every((item) => item.args.data.processingStatus !== 'READY'));
});
