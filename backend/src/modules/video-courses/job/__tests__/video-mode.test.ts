import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { videoPollingWorkerEnabled } from '../../services/video-worker-mode.js';
import { enqueueVideoProcessing } from '../../../../core/tasks/producer.js';

test('CA6: worker de vídeo por polling só no legado', () => {
  assert.equal(videoPollingWorkerEnabled({}), true);
  assert.equal(videoPollingWorkerEnabled({ TASK_QUEUE_DRIVER_VIDEO_PROCESSING: 'bullmq' }), true);
  assert.equal(videoPollingWorkerEnabled({ TASK_QUEUE_DRIVER_VIDEO_PROCESSING: 'cloudtasks' }), false);
});

test('CA6: em cloudtasks o processo video-course-worker sai com 0 sem loop nem conexão', async () => {
  const entry = fileURLToPath(new URL('../../../../video-course-worker.ts', import.meta.url));
  const testEnv = fileURLToPath(new URL('../../../../core/tasks/__tests__/test-env.ts', import.meta.url));
  const out = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', testEnv, entry], { env: { ...process.env, TASK_QUEUE_DRIVER_VIDEO_PROCESSING: 'cloudtasks', DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x' } });
    let stdout = ''; child.stdout.on('data', (c) => { stdout += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, stdout }); });
  });
  assert.equal(out.code, 0);
  assert.match(out.stdout, /video_course\.worker_disabled_cloudtasks/);
});

test('R1: producer só enfileira em cloudtasks, com chave de disparo estável por pedido', async () => {
  const calls: unknown[] = [];
  const queue = { enqueue: async (...args: unknown[]) => { calls.push(args); } };
  assert.equal(await enqueueVideoProcessing(queue, { videoId: 'v', version: 2, requestId: 'r' }, {}), false);
  assert.equal(await enqueueVideoProcessing(queue, { videoId: 'v', version: 2, requestId: 'r' }, { TASK_QUEUE_DRIVER_VIDEO_PROCESSING: 'cloudtasks' }), true);
  assert.deepEqual(calls, [['video-processing', { videoId: 'v', version: 2, dispatchKey: 'video:v:v2:r' }, { idempotencyKey: 'video:v:v2:r' }]]);
});
