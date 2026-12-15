import assert from 'node:assert/strict';
import test from 'node:test';
import { corsAllowedHeaders, corsOrigins, env, isCorsOriginAllowed } from '../env.js';

test('inclui a origem pública do frontend nas origens CORS permitidas', () => {
  assert.ok(env.PUBLIC_FRONT_URL);

  const publicFrontOrigin = env.PUBLIC_FRONT_URL!.replace(/\/+$/, '');
  assert.ok(corsOrigins.includes(publicFrontOrigin));
});

test('permite o domínio público com e sem www', () => {
  assert.equal(isCorsOriginAllowed('https://meumonitoria.com.br'), true);
  assert.equal(isCorsOriginAllowed('https://www.meumonitoria.com.br'), true);
});

test('CORS permite o cabeçalho de bypass do aviso do ngrok', () => {
  assert.ok(corsAllowedHeaders.includes('ngrok-skip-browser-warning'));
});

test('não libera uma origem pública não configurada só porque está em desenvolvimento', () => {
  assert.equal(isCorsOriginAllowed('https://random-123.ngrok-free.app'), false);
});

test('mantém localhost permitido para desenvolvimento local', () => {
  assert.equal(isCorsOriginAllowed('http://localhost:3000'), true);
});

test('localhost/127.0.0.1 não é origem permitida em produção (checagem do padrão usado em isCorsOriginAllowed)', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = "import('./src/config/env.ts').then((m)=>console.log(JSON.stringify([m.isCorsOriginAllowed('http://localhost:3000'),m.isCorsOriginAllowed('http://127.0.0.1:5173'),m.isCorsOriginAllowed('https://www.meumonitoria.com.br')])))";
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { env: { ...process.env, NODE_ENV: 'production' }, encoding: 'utf8' });
  assert.equal(result.stdout.trim().split('\n').pop(), '[false,false,true]', result.stderr);
});
