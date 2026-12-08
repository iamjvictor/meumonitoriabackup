import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../error-handler.js';
import type { SafeErrorLogEntry } from '../safe-error-logger.js';

test('DELETE messages with empty JSON never returns 500 and no content type remains 204', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const logs: SafeErrorLogEntry[] = [];
  app.setErrorHandler(createErrorHandler((entry) => logs.push(entry)));

  let handlerRuns = 0;
  app.delete('/student/monitors/:monitorId/chat/subjects/:subjectId/messages', async (_request, reply) => {
    handlerRuns += 1;
    return reply.code(204).send();
  });

  const path = '/student/monitors/00000000-0000-4000-8000-000000000001/chat/subjects/00000000-0000-4000-8000-000000000002/messages';
  const jsonEmptyBody = await app.inject({ method: 'DELETE', url: path, headers: { 'content-type': 'application/json' }, payload: '' });
  assert.equal(jsonEmptyBody.statusCode, 400);
  assert.equal(jsonEmptyBody.json().error.code, 'EMPTY_JSON_BODY');
  assert.match(jsonEmptyBody.json().error.message, /corpo JSON está vazio/i);
  assert.equal(handlerRuns, 0);

  const withoutContentType = await app.inject({ method: 'DELETE', url: path });
  assert.equal(withoutContentType.statusCode, 204);
  assert.equal(handlerRuns, 1);
  assert.equal(logs[0]?.code, 'FST_ERR_CTP_EMPTY_JSON_BODY');
  assert.match(logs[0]?.message ?? '', /body|empty/i);
});
