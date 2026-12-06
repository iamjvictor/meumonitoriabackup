import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('video provisioning is dry-run by default and prints queue, job, APIs and IAM commands', async () => {
  const root = path.resolve(import.meta.dirname, '../../../../..');
  const script = path.join(root, 'cloudrun/provision-video.sh');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'video-provision-dry-run-'));
  try {
    const bin = path.join(temp, 'bin'); await mkdir(bin);
    const marker = path.join(temp, 'gcloud-called');
    await writeFile(path.join(bin, 'gcloud'), `#!/bin/sh\nprintf called >> '${marker}'\nexit 99\n`, { mode: 0o755 });
    const result = spawnSync('bash', [script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PROJECT: 'video-test', LOCATION: 'test-region', VIDEO_JOB_SA: 'video-job@video-test.iam.gserviceaccount.com', API_SA: 'api@video-test.iam.gserviceaccount.com', VIDEO_BUCKET: 'video-test-bucket', VIDEO_PROCESSOR_IMAGE: 'region-docker.pkg.dev/video-test/video/processor:test' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(marker, 'utf8').catch(() => ''), '');
    const commands = result.stdout.split('\n');
    for (const fragment of [
      'tasks queues create video-processing', 'tasks queues update video-processing',
      'run jobs create video-processor', 'run jobs update video-processor',
      '--cpu 4', '--memory 8Gi', '--task-timeout 24h', '--max-retries 0',
      'services enable speech.googleapis.com', 'roles/speech.client',
      'storage buckets add-iam-policy-binding gs://video-test-bucket', 'roles/storage.objectAdmin',
      '--max-attempts 5', '--min-backoff 10s', '--max-backoff 300s', '--max-concurrent-dispatches 5',
      '--command node --args /app/backend/dist/video-job.js', 'run jobs add-iam-policy-binding video-processor', 'serviceAccount:api@video-test.iam.gserviceaccount.com', 'roles/run.jobsExecutorWithOverrides',
    ]) assert.ok(commands.some((line) => line.includes(fragment)), `comando ausente: ${fragment}`);
    // A SA do job não recebe papéis de disparo; só quem dispara (API).
    assert.ok(!commands.some((line) => line.includes('serviceAccount:video-job@') && line.includes('roles/run.')));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
