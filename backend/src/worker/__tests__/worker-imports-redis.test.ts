import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Importa todos os módulos estáticos de worker.ts num processo filho com REDIS_URL apontando para um servidor TCP local
// que conta conexões: nenhum import pode abrir conexão ao Redis (as de fila só nascem para filas em bullmq).
test('imports estáticos de worker.ts não abrem conexão ao Redis', async () => {
  const workerPath = fileURLToPath(new URL('../../worker.ts', import.meta.url));
  const source = readFileSync(workerPath, 'utf8');
  const specs = [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]!).filter((s) => s.startsWith('.'));
  const urls = specs.map((s) => new URL(s.replace(/\.js$/, '.ts'), new URL('file://' + workerPath)).href);
  let connections = 0;
  const server = createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const script = `for (const u of ${JSON.stringify(urls)}) await import(u); await new Promise((r) => setTimeout(r, 800)); process.exit(0);`;
  const testEnv = fileURLToPath(new URL('../../core/tasks/__tests__/test-env.ts', import.meta.url));
  const code = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--import', testEnv, '--input-type=module', '-e', script], {
      env: { ...process.env, REDIS_URL: `redis://127.0.0.1:${port}`, DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x' }, stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.on('exit', (c) => resolve(c ?? 1));
  });
  server.close();
  assert.equal(code, 0);
  assert.equal(connections, 0, `conexões abertas ao Redis durante os imports: ${connections}`);
});
