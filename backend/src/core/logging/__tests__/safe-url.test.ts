import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { AppError } from '../../errors/app-error.js';
import { createErrorHandler } from '../../errors/error-handler.js';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import { logRequestReceived } from '../request-received-log.js';
import { safeUrlForLog } from '../safe-url.js';

const TOKEN = 'v1.eyJ1IjoidXNlciJ9.assinatura-secreta-do-token';

test('safeUrlForLog redige pt em qualquer posição e preserva o resto', () => {
  assert.equal(safeUrlForLog(`/p/master.m3u8?pt=${TOKEN}`), '/p/master.m3u8?pt=[REDACTED]');
  assert.equal(safeUrlForLog(`/p?a=1&pt=${TOKEN}&b=2`), '/p?a=1&pt=[REDACTED]&b=2');
  assert.equal(safeUrlForLog('/p?a=1'), '/p?a=1');
});

test('requisição com ?pt=: nenhum log (entrada, sessão ausente, erro) contém o valor do token', async () => {
  const captured: string[] = [];
  const original = { log: console.log, error: console.error, info: console.info, warn: console.warn };
  for (const level of ['log', 'error', 'info', 'warn'] as const) console[level] = (...args: unknown[]) => { captured.push(JSON.stringify(args)); };
  const app = Fastify();
  try {
    await app.register(cookie);
    app.setErrorHandler(createErrorHandler((entry) => captured.push(JSON.stringify(entry))));
    app.addHook('onRequest', async (request) => { logRequestReceived(request); }); // mesmo hook do server.ts
    app.get('/playback/*', { onRequest: authMiddleware }, async () => ({ ok: true })); // sem sessão: loga "Sessao nao enviada" e dá 401
    app.get('/falha', async () => { throw new AppError({ code: 'X', statusCode: 500, publicMessage: 'erro' }); });
    const unauth = await app.inject({ method: 'GET', url: `/playback/master.m3u8?pt=${TOKEN}` });
    assert.equal(unauth.statusCode, 401);
    await app.inject({ method: 'GET', url: `/falha?pt=${TOKEN}` });
    const all = captured.join('\n');
    assert.ok(captured.length >= 4, 'houve logs de entrada, sessão ausente e erro');
    assert.ok(!all.includes(TOKEN), 'token íntegro vazou');
    assert.ok(!all.includes('assinatura-secreta-do-token'), 'parte do token vazou');
    assert.ok(all.includes('pt=[REDACTED]'));
  } finally {
    Object.assign(console, original);
    await app.close();
  }
});
