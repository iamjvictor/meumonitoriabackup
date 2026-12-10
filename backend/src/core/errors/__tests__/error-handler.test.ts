import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { AppError } from '../app-error.js';
import { createErrorHandler } from '../error-handler.js';
import type { SafeErrorLogEntry } from '../safe-error-logger.js';

function replySpy() {
  return {
    statusCode: 0,
    payload: undefined as unknown,
    code(value: number) { this.statusCode = value; return this; },
    send(value: unknown) { this.payload = value; return this; },
  };
}

test('responde AppError e registra somente metadados seguros', () => {
  const logs: unknown[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const reply = replySpy();

  handler(
    new AppError({
      code: 'FORBIDDEN',
      statusCode: 403,
      publicMessage: 'Acesso negado.',
      internalDetails: { token: 'secret-token', password: 'secret-password' },
    }),
    { id: 'request-1', method: 'GET', url: '/private' },
    reply,
  );

  assert.equal(reply.statusCode, 403);
  assert.deepEqual(reply.payload, { error: { code: 'FORBIDDEN', message: 'Acesso negado.', details: null } });
  assert.equal(JSON.stringify(logs).includes('secret-token'), false);
  assert.equal(JSON.stringify(logs).includes('secret-password'), false);
});

test('converte erro inesperado e ZodError para contratos seguros', () => {
  const logs: unknown[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const unexpectedReply = replySpy();
  const validationReply = replySpy();

  handler(new Error('database password secret'), { id: 'request-2', method: 'POST', url: '/x' }, unexpectedReply);
  handler(z.object({ email: z.string().email() }).safeParse({ email: 'invalid' }).error, { id: 'request-3', method: 'POST', url: '/x' }, validationReply);

  assert.equal(unexpectedReply.statusCode, 500);
  assert.deepEqual(unexpectedReply.payload, { error: { code: 'INTERNAL_SERVER_ERROR', message: 'Erro interno do servidor.', details: null } });
  assert.equal(validationReply.statusCode, 422);
  assert.deepEqual(validationReply.payload, { error: { code: 'VALIDATION_ERROR', message: 'Dados de entrada inválidos.', details: null } });
  assert.equal(JSON.stringify(logs).includes('database password secret'), false);
});

test('converte erro nativo de validação do Fastify sem expor detalhes', () => {
  const logs: unknown[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const reply = replySpy();
  const error = Object.assign(new Error('body validation failed'), {
    validation: [{ keyword: 'required', params: { missingProperty: 'email' } }],
  });

  handler(error, { id: 'request-4', method: 'POST', url: '/users' }, reply);

  assert.equal(reply.statusCode, 422);
  assert.deepEqual(reply.payload, { error: { code: 'VALIDATION_ERROR', message: 'Dados de entrada inválidos.', details: null } });
  assert.equal(JSON.stringify(logs).includes('missingProperty'), false);
});

test('registra código e mensagem sanitizada do erro sem expor dados sensíveis', () => {
  const logs: unknown[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const reply = replySpy();
  const error = Object.assign(new Error('Rejeitado: aluno@example.com CPF 123.456.789-01 token=secret-token'), {
    code: 'FST_ERR_CTP_EMPTY_JSON_BODY',
    statusCode: 400,
  });

  handler(error, { id: 'request-5', method: 'DELETE', url: '/chat/messages' }, reply);

  assert.equal(reply.statusCode, 400);
  assert.equal(JSON.stringify(logs).includes('FST_ERR_CTP_EMPTY_JSON_BODY'), true);
  assert.equal(JSON.stringify(logs).includes('Rejeitado:'), true);
  assert.equal(JSON.stringify(logs).includes('aluno@example.com'), false);
  assert.equal(JSON.stringify(logs).includes('123.456.789-01'), false);
  assert.equal(JSON.stringify(logs).includes('secret-token'), false);
});

test('não registra mensagem de erros de banco e usa o status HTTP final no log', () => {
  const logs: SafeErrorLogEntry[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const dbError = Object.assign(new Error('Unique constraint failed for Joao Silva'), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2002',
  });
  const reply = replySpy();

  handler(dbError, { id: 'request-6', method: 'POST', url: '/users' }, reply);

  assert.equal(reply.statusCode, 500);
  assert.equal(logs[0]?.code, 'P2002');
  assert.equal(logs[0]?.name, 'PrismaClientKnownRequestError');
  assert.equal('message' in (logs[0] ?? {}), false);
  assert.equal(JSON.stringify(logs).includes('Joao Silva'), false);
});

test('registra no log o status final convertido para erros legados', () => {
  const logs: SafeErrorLogEntry[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const reply = replySpy();

  handler(new Error('STUDENT_NOT_FOUND'), { id: 'request-7', method: 'GET', url: '/students/me' }, reply);

  assert.equal(reply.statusCode, 404);
  assert.equal(logs[0]?.statusCode, 404);
});

test('omite mensagens de parse JSON que podem conter trechos do corpo', () => {
  const logs: SafeErrorLogEntry[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const parserError = Object.assign(new Error('Unexpected token in JSON near Joao Silva'), {
    name: 'FastifyError',
    code: 'FST_ERR_CTP_INVALID_JSON_BODY',
    statusCode: 400,
  });

  handler(parserError, { id: 'request-8', method: 'POST', url: '/messages' }, replySpy());

  assert.equal(logs[0]?.code, 'FST_ERR_CTP_INVALID_JSON_BODY');
  assert.equal(logs[0]?.name, 'FastifyError');
  assert.equal('message' in (logs[0] ?? {}), false);
  assert.equal(JSON.stringify(logs).includes('Joao Silva'), false);
});

test('erro 429 do rate-limit vira RATE_LIMITED em portugues com Retry-After', () => {
  const logs: unknown[] = [];
  const handler = createErrorHandler((entry) => logs.push(entry));
  const headers: Record<string, unknown> = {};
  const reply = { ...replySpy(), header(name: string, value: string | number) { headers[name] = value; return this; } };
  const error = Object.assign(new Error('Rate limit exceeded, retry in 14 minutes'), { statusCode: 429, ttl: 840_500 });

  handler(error, { id: 'request-429', method: 'POST', url: '/api/v1/auth/login' }, reply);

  assert.equal(reply.statusCode, 429);
  assert.deepEqual(reply.payload, {
    error: { code: 'RATE_LIMITED', message: 'Muitas tentativas. Tente novamente em alguns minutos.', details: null },
  });
  assert.equal(headers['retry-after'], 841);
});

test('erro 429 sem ttl nao inventa Retry-After e nao vira 500', () => {
  const handler = createErrorHandler(() => {});
  const headers: Record<string, unknown> = {};
  const reply = { ...replySpy(), header(name: string, value: string | number) { headers[name] = value; return this; } };
  handler({ statusCode: 429, message: 'x' }, { id: 'r', method: 'GET', url: '/' }, reply);
  assert.equal(reply.statusCode, 429);
  assert.equal(headers['retry-after'], undefined);
});
