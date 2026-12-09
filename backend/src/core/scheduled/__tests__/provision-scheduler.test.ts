import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('Scheduler provisioning é dry-run por padrão e cria/update com OIDC e crons definidos', async () => {
  const root = path.resolve(import.meta.dirname, '../../../../..');
  const script = path.join(root, 'cloudrun/provision-scheduler.sh');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'scheduler-dry-run-'));
  try {
    const bin = path.join(temp, 'bin');
    await mkdir(bin);
    const marker = path.join(temp, 'gcloud-called');
    await writeFile(path.join(bin, 'gcloud'), `#!/bin/sh\nprintf called >> '${marker}'\nexit 99\n`, { mode: 0o755 });
    const result = spawnSync('bash', [script], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, PROJECT: 'test-project', LOCATION: 'test-region', INVOKER_SA: 'invoker@example.test', API_BASE_URL: 'https://api.example.test' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(marker, 'utf8').catch(() => ''), '');
    for (const [name, cron, route] of ([
      ['email-outbox', '*/15 * * * *', '/internal/scheduled/email-outbox'],
      ['payment-webhooks-recovery', '*/5 * * * *', '/internal/scheduled/payment-webhooks-recovery'],
      ['payment-account-webhooks-sync', '*/15 * * * *', '/internal/scheduled/payment-account-webhooks-sync'],
      ['question-bank-recovery', '*/10 * * * *', '/internal/scheduled/question-bank-recovery'],
      ['chat-images-cleanup', '0 * * * *', '/internal/scheduled/chat-images-cleanup'],
      ['daily-challenge', '0 0 * * *', '/internal/scheduled/daily-challenge'],
      ['reconcile-documents', '*/15 * * * *', '/internal/tasks/reconcile-documents'],
    ] as const)) {
      const lines = result.stdout.split('\n');
      const create = lines.find((line) => line.includes(`scheduler jobs create http ${name}`));
      assert.ok(create, `create ausente para ${name}`);
      assert.ok(create.includes(`--schedule ${cron.replaceAll('*', '\\*').replaceAll(' ', '\\ ')}`));
      assert.ok(create.includes(`--uri https://api.example.test${route}`));
      assert.ok(create.includes('--oidc-service-account-email invoker@example.test'));
      assert.ok(create.includes(`--oidc-token-audience https://api.example.test${route}`));
      assert.ok(lines.some((line) => line.includes(`scheduler jobs update http ${name}`)));
    }
    assert.match(result.stdout, /--time-zone America\/Sao_Paulo/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('Scheduler provisioning aceita override de cadência por variável', async () => {
  const root = path.resolve(import.meta.dirname, '../../../../..');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'scheduler-override-'));
  try {
    const bin = path.join(temp, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'gcloud'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const result = spawnSync('bash', [path.join(root, 'cloudrun/provision-scheduler.sh')], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, INVOKER_SA: 'i@example.test', API_BASE_URL: 'https://api.example.test', CRON_EMAIL_OUTBOX: '*/30 * * * *' } });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    assert.ok(lines.find((l) => l.includes('scheduler jobs update http email-outbox'))?.includes('--schedule \\*/30\\ \\*\\ \\*\\ \\*\\ \\*'));
    assert.ok(lines.find((l) => l.includes('scheduler jobs create http question-bank-recovery'))?.includes('--schedule \\*/10\\ '));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
