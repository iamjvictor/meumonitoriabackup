import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { createCorsOptions, createCorsOriginGuard } from '../cors-options.js';

const allowedOrigin = 'http://localhost:3000';
const isAllowedOrigin = (origin: string) => origin === allowedOrigin;

async function buildCorsApp(
  warn?: (message: string, details: { event: string; origin: string }) => void,
  now?: () => number,
) {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', createCorsOriginGuard(isAllowedOrigin, warn, now));
  await app.register(cors, createCorsOptions(isAllowedOrigin, ['Content-Type']));

  let actionHandlerCalls = 0;
  let webhookHandlerCalls = 0;
  let taskHandlerCalls = 0;
  app.post('/action', async () => {
    actionHandlerCalls++;
    return { ok: true };
  });
  app.post('/api/v1/webhooks/asaas', async () => {
    webhookHandlerCalls++;
    return { ok: true };
  });
  app.post('/internal/tasks/document-stage-check', async () => {
    taskHandlerCalls++;
    return { ok: true };
  });
  await app.ready();
  return {
    app,
    handlerCalls: () => ({ action: actionHandlerCalls, webhook: webhookHandlerCalls, task: taskHandlerCalls }),
  };
}

test('preflight from an allowed origin returns 204 with CORS headers', async () => {
  const { app } = await buildCorsApp();
  try {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/action',
      headers: {
        origin: allowedOrigin,
        'access-control-request-method': 'POST',
      },
    });

    assert.equal(response.statusCode, 204);
    assert.equal(response.headers['access-control-allow-origin'], allowedOrigin);
    assert.match(String(response.headers['access-control-allow-methods']), /POST/);
  } finally {
    await app.close();
  }
});

test('blocked preflight and simple POST return 403 before any handler, with one sanitized warning per minute', async () => {
  const warnings: Array<{ message: string; details: { event: string; origin: string } }> = [];
  const now = () => 1_000;
  const { app, handlerCalls } = await buildCorsApp((message, details) => warnings.push({ message, details }), now);
  const blockedOrigin = 'https://untrusted.example.test/private?token=not-for-logs';
  try {
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/action',
      headers: { origin: blockedOrigin, 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.statusCode, 403);
    assert.equal(preflight.json().error.code, 'CORS_ORIGIN_NOT_ALLOWED');
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);

    const simplePost = await app.inject({
      method: 'POST',
      url: '/action',
      headers: { origin: blockedOrigin, cookie: 'session=test', 'content-type': 'text/plain' },
      payload: 'trigger',
    });
    assert.equal(simplePost.statusCode, 403);
    assert.equal(simplePost.json().error.code, 'CORS_ORIGIN_NOT_ALLOWED');
    assert.equal(simplePost.headers['access-control-allow-origin'], undefined);
    assert.deepEqual(handlerCalls(), { action: 0, webhook: 0, task: 0 });
    assert.deepEqual(warnings, [{
      message: 'Origem CORS recusada',
      details: { event: 'security.cors_origin_rejected', origin: 'https://untrusted.example.test' },
    }]);
  } finally {
    await app.close();
  }
});

test('requests without Origin still reach webhook and internal task handlers', async () => {
  const { app, handlerCalls } = await buildCorsApp();
  try {
    const webhook = await app.inject({ method: 'POST', url: '/api/v1/webhooks/asaas', payload: { event: 'PAYMENT_CONFIRMED' } });
    const task = await app.inject({ method: 'POST', url: '/internal/tasks/document-stage-check', payload: { jobId: 'job-test' } });

    assert.equal(webhook.statusCode, 200);
    assert.equal(task.statusCode, 200);
    assert.deepEqual(handlerCalls(), { action: 0, webhook: 1, task: 1 });
  } finally {
    await app.close();
  }
});
