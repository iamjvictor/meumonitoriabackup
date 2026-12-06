import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { TASK_QUEUE_RETRY_POLICY, retryWindowSeconds, type QueueName } from '../../task-queue.js';

test('provision script defaults to dry-run and prints every queue and IAM command', async () => {
  const root = path.resolve(import.meta.dirname, '../../../../../..');
  const script = path.join(root, 'cloudrun/provision-cloud-tasks.sh');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cloud-tasks-dry-run-'));
  try {
    const bin = path.join(temp, 'bin');
    await mkdir(bin);
    const marker = path.join(temp, 'gcloud-called');
    const fakeGcloud = path.join(bin, 'gcloud');
    await writeFile(fakeGcloud, `#!/bin/sh\nprintf called >> '${marker}'\nexit 99\n`, { mode: 0o755 });
    const result = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        PROJECT: 'test-project',
        LOCATION: 'test-region',
        INVOKER_SA: 'invoker@test-project.iam.gserviceaccount.com',
        CALLER_SA: 'caller@test-project.iam.gserviceaccount.com',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(await readFile(marker, 'utf8').catch(() => ''), '');
    for (const queue of [
      'payments-webhooks',
      'monitor-documents',
      'monitor-question-bank-materialization',
      'monitor-weekly-simulations',
    ]) assert.match(result.stdout, new RegExp(`tasks\\ queues\\ create ${queue}`));
    assert.match(result.stdout, /--max-attempts 10 --min-backoff 5s --max-backoff 600s/);
    assert.match(result.stdout, /--max-attempts 5 --min-backoff 5s --max-backoff 300s/);
    assert.match(result.stdout, /--max-concurrent-dispatches 5/);
    assert.match(result.stdout, /--max-concurrent-dispatches 2/);
    assert.match(result.stdout, /roles\/cloudtasks\.enqueuer/);
    assert.match(result.stdout, /roles\/iam\.serviceAccountUser/);
    for (const queue of Object.keys(TASK_QUEUE_RETRY_POLICY) as QueueName[]) {
      const policy = TASK_QUEUE_RETRY_POLICY[queue];
      assert.match(result.stdout, new RegExp(`tasks\\ queues\\ create ${queue} .*--max-attempts ${policy.maxAttempts} --min-backoff ${policy.minBackoffSeconds}s --max-backoff ${policy.maxBackoffSeconds}s --max-concurrent-dispatches ${policy.maxConcurrentDispatches}`));
      assert.equal(retryWindowSeconds(queue), policy.maxBackoffSeconds * policy.maxAttempts);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
