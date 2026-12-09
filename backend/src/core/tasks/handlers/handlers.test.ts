import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermanentTaskError } from '../task-queue.js';
import { createDocumentHandler, createQuestionBankHandler, createWeeklySimulationHandler } from './handlers.js';

test('document forwards attempt and marks final failure once', async () => {
  const calls: unknown[] = [];
  const handler = createDocumentHandler({ process: async (...args) => { calls.push(args); throw new Error('failed'); } }, async (...args) => { calls.push(args); });
  await assert.rejects(handler({ documentId: 'doc' }, { attempt: 2, maxAttempts: 3, taskName: 'job' }));
  assert.equal(calls.length, 1);
  await assert.rejects(handler({ documentId: 'doc' }, { attempt: 3, maxAttempts: 3, taskName: 'job' }));
  assert.deepEqual(calls[1], ['doc', { jobId: 'job', attempt: 3, signal: undefined, fenceToken: undefined }]);
  assert.deepEqual(calls[2], ['doc', 'failed']);
});
test('question bank and weekly handlers forward arguments', async () => {
  const calls: unknown[] = [];
  await createQuestionBankHandler({ process: async (...args) => { calls.push(args); } })({ runId: 'run' }, { attempt: 2, maxAttempts: 5 });
  await createWeeklySimulationHandler({ process: async (...args) => { calls.push(args); } })({ simulationId: 'sim' }, { attempt: 1 });
  assert.deepEqual(calls, [['run', 2, 5, undefined, undefined], ['sim', undefined, undefined]]);
});
test('invalid payloads are permanent errors', async () => {
  for (const handler of [createDocumentHandler({ process: async () => {} }, async () => {}), createQuestionBankHandler({ process: async () => {} }), createWeeklySimulationHandler({ process: async () => {} })]) {
    await assert.rejects((handler as Function)(null, { attempt: 1 }), PermanentTaskError);
    await assert.rejects((handler as Function)({}, { attempt: 1 }), PermanentTaskError);
  }
});

test('permanent document errors become PermanentTaskError and are recorded once; transient errors stay retryable', async () => {
  const { DocChunkerClientError } = await import('../../../worker/services/doc-chunker/doc-chunker.client.js');
  const marked: unknown[] = [];
  const mk = (err: Error) => createDocumentHandler({ process: async () => { throw err; } }, async (...a) => { marked.push(a); });
  await assert.rejects(mk(new DocChunkerClientError('INVALID_PDF', 'O Doc-chunker recusou a solicitação.', 400))({ documentId: 'd' }, { attempt: 1, maxAttempts: 3 }), PermanentTaskError);
  assert.equal(marked.length, 1);
  await assert.rejects(mk(Object.assign(new Error('INVALID_PDF'), { code: 'INVALID_PDF' }))({ documentId: 'd' }, { attempt: 1, maxAttempts: 3 }), PermanentTaskError);
  for (const err of [new DocChunkerClientError('DOC_CHUNKER_HTTP_ERROR', 'x', 503), new DocChunkerClientError('X', 'x', 429), new Error('connect ECONNREFUSED'), Object.assign(new Error('db'), { code: 'P1001' })]) {
    await assert.rejects(mk(err)({ documentId: 'd' }, { attempt: 1, maxAttempts: 3 }), (e) => !(e instanceof PermanentTaskError));
  }
  assert.equal(marked.length, 2);
});
test('weekly simulation without approved questions is permanent', async () => {
  await assert.rejects(createWeeklySimulationHandler({ process: async () => { throw new Error('NO_APPROVED_QUESTIONS'); } })({ simulationId: 's' }, { attempt: 1 }), PermanentTaskError);
  await assert.rejects(createWeeklySimulationHandler({ process: async () => { throw new Error('ECONNRESET'); } })({ simulationId: 's' }, { attempt: 1 }), (e) => !(e instanceof PermanentTaskError));
});

test('doc-chunker 401/403/404, hash mismatch e storage ausente seguem transitórios', async () => {
  const { DocChunkerClientError } = await import('../../../worker/services/doc-chunker/doc-chunker.client.js');
  const { isPermanentDocumentError } = await import('../permanent-errors.js');
  for (const st of [401, 403, 404]) assert.equal(isPermanentDocumentError(new DocChunkerClientError('DOC_CHUNKER_HTTP_ERROR', 'x', st)), false);
  for (const st of [400, 413, 415, 422]) assert.equal(isPermanentDocumentError(new DocChunkerClientError('DOC_CHUNKER_HTTP_ERROR', 'x', st)), true);
  assert.equal(isPermanentDocumentError(Object.assign(new Error('INPUT_HASH_MISMATCH'), { code: 'INPUT_HASH_MISMATCH' })), false);
  assert.equal(isPermanentDocumentError(new Error('Arquivo nao encontrado no storage.')), false);
  assert.equal(isPermanentDocumentError(new Error('fetch failed: O PDF não possui páginas válidas')), false);
});

test('parser job FAILED (CLOUD_RUN_EXECUTION_FAILED / JOB_FAILED) é permanente: 1ª tentativa grava FAILED com mensagem ao professor', async () => {
  const { CloudRunJobError } = await import('../../../worker/services/document-parser/cloud-run-job-fetch.adapter.js');
  const { isPermanentDocumentError } = await import('../permanent-errors.js');
  assert.equal(isPermanentDocumentError(new CloudRunJobError('CLOUD_RUN_EXECUTION_FAILED', 502)), true);
  assert.equal(isPermanentDocumentError(new CloudRunJobError('JOB_FAILED', 502)), true);
  assert.equal(isPermanentDocumentError(new CloudRunJobError('CLOUD_RUN_POLL_HTTP_503', 502)), false);
  const marked: Array<[string, string]> = [];
  const service = { handlesFinalFailure: true, process: async (_id: string, ctx: { onFinalFailure?: (e: unknown) => Promise<unknown> }) => { await ctx.onFinalFailure!(new CloudRunJobError('JOB_FAILED', 502)); throw new CloudRunJobError('JOB_FAILED', 502); } };
  const handler = createDocumentHandler(service, async (id, message) => { marked.push([id, message]); });
  await assert.rejects(handler({ documentId: 'doc' }, { attempt: 1, maxAttempts: 5 }), PermanentTaskError);
  assert.deepEqual(marked, [['doc', 'PDF escaneado (só imagem) não é suportado: envie um PDF com texto selecionável.']]);
});

test('"Nenhum chunk recuperavel" é permanente e vira mensagem de negócio', async () => {
  const { isPermanentDocumentError } = await import('../permanent-errors.js');
  const { professorFailureMessage } = await import('./handlers.js');
  const err = new Error('Nenhum chunk recuperavel foi produzido apos a validacao de qualidade.');
  assert.equal(isPermanentDocumentError(err), true);
  assert.equal(professorFailureMessage(err), 'Não encontramos conteúdo aproveitável no documento.');
  assert.equal(professorFailureMessage(new Error('connect ECONNREFUSED 10.0.0.1:5432')), 'connect ECONNREFUSED 10.0.0.1:5432');
});

test('falha permanente não volta a PROCESSING: resposta 200 sem reentrega; transitória de 1ª tentativa não grava FAILED e responde erro para retry', async () => {
  const { DocChunkerClientError } = await import('../../../worker/services/doc-chunker/doc-chunker.client.js');
  const marked: string[] = [];
  const service = (err: Error) => ({ handlesFinalFailure: true, process: async (_id: string, ctx: { onFinalFailure?: (e: unknown) => Promise<unknown> }) => { await ctx.onFinalFailure!(err); throw err; } });
  const markFailed = async (_id: string, message: string) => { marked.push(message); };
  await assert.rejects(createDocumentHandler(service(new DocChunkerClientError('INVALID_PDF', 'x', 422)), markFailed)({ documentId: 'd' }, { attempt: 1, maxAttempts: 5 }), PermanentTaskError);
  assert.equal(marked.length, 1);
  const transient = new DocChunkerClientError('DOC_CHUNKER_HTTP_ERROR', 'x', 503);
  await assert.rejects(createDocumentHandler(service(transient), markFailed)({ documentId: 'd' }, { attempt: 1, maxAttempts: 5 }), (e) => e === transient);
  assert.equal(marked.length, 1, 'transitória na 1ª tentativa não grava FAILED');
  await assert.rejects(createDocumentHandler(service(transient), markFailed)({ documentId: 'd' }, { attempt: 5, maxAttempts: 5 }), (e) => e === transient);
  assert.equal(marked.length, 2, 'transitória na última tentativa grava FAILED e segue com erro 5xx');
});
