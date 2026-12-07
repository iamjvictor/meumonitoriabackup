import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { createCorsOptions } from '../cors-options.js';

async function buildCorsApp(warn?: (message: string, details: { event: string; origin: string }) => void) {
  const app = Fastify({ logger: false });
  await app.register(cors, createCorsOptions((origin) => origin === 'http://localhost:3000', ['Content-Type'], warn));
  app.get('/health', async () => ({ status: 'ok' }));
  await app.ready();
  return app;
}

test('preflight from an allowed origin returns 204 with CORS headers', async () => {
  const app = await buildCorsApp();
  try {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'GET',
      },
    });

    assert.equal(response.statusCode, 204);
    assert.equal(response.headers['access-control-allow-origin'], 'http://localhost:3000');
    assert.match(String(response.headers['access-control-allow-methods']), /GET/);
  } finally {
    await app.close();
  }
});

test('preflight from a rejected origin is not a 500 and has no allow-origin header', async () => {
  const warnings: Array<{ message: string; details: { event: string; origin: string } }> = [];
  const app = await buildCorsApp((message, details) => warnings.push({ message, details }));
  try {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/health',
      headers: {
        origin: 'https://untrusted.example.test/private?token=not-for-logs',
        'access-control-request-method': 'GET',
      },
    });

    assert.notEqual(response.statusCode, 500);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(warnings, [{
      message: 'Origem CORS recusada',
      details: { event: 'security.cors_origin_rejected', origin: 'https://untrusted.example.test' },
    }]);
  } finally {
    await app.close();
  }
});
