import assert from 'node:assert/strict';
import test from 'node:test';
import { getWorkerHealth, startWorkerHeartbeat, WORKER_HEARTBEAT_INTERVAL_MS, WORKER_HEARTBEAT_KEY, WORKER_HEARTBEAT_TTL_SECONDS, buildWorkerHeartbeatKey } from '../worker-health.js';

test('mantém heartbeat com intervalo e TTL compatíveis com polling reduzido', () => {
  assert.equal(WORKER_HEARTBEAT_INTERVAL_MS, 120_000);
  assert.equal(WORKER_HEARTBEAT_TTL_SECONDS, 300);
});

test('mantém o heartbeat legado de produção e separa o sandbox', async () => {
  const keys: string[] = [];
  await getWorkerHealth({ async get(key) { keys.push(key); return 'worker'; } }, 'production');
  await getWorkerHealth({ async get(key) { keys.push(key); return 'worker'; } }, 'sandbox');

  assert.equal(buildWorkerHeartbeatKey('production'), WORKER_HEARTBEAT_KEY);
  assert.notEqual(buildWorkerHeartbeatKey('production'), buildWorkerHeartbeatKey('sandbox'));
  assert.deepEqual(keys, [buildWorkerHeartbeatKey('production'), buildWorkerHeartbeatKey('sandbox')]);
});

test('exige ambiente explícito ao montar chave do heartbeat', () => {
  assert.throws(() => buildWorkerHeartbeatKey(undefined as never), /environment must be explicitly set/);
});

test('publicação do heartbeat escreve na mesma chave isolada que a leitura do sandbox', () => {
  const keys: string[] = [];
  const stop = startWorkerHeartbeat({
    async get(key) { keys.push(key); return null; },
    async set(key) { keys.push(key); return 'OK'; },
  }, 'sandbox', 60_000);
  stop();

  assert.deepEqual(keys, [buildWorkerHeartbeatKey('sandbox')]);
});

test('considera o worker saudável quando o heartbeat existe no Redis', async () => {
  const health = await getWorkerHealth({
    async get() { return 'worker-123'; },
  }, 'production');

  assert.deepEqual(health, { ready: true });
});

test('considera o worker indisponível quando o heartbeat não existe', async () => {
  const health = await getWorkerHealth({
    async get() { return null; },
  }, 'production');

  assert.deepEqual(health, { ready: false });
});
