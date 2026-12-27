import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { AppError } from '../../core/errors/app-error.js';
import { createErrorHandler } from '../../core/errors/error-handler.js';
import { mapDocumentError, mapDocumentWarning } from '../../modules/documents/document-error-message.js';

// Run with: node --experimental-test-module-mocks --import tsx --import ./src/core/tasks/__tests__/test-env.ts --test <this file>
const authUrl = new URL('../../middleware/auth.middleware.js', import.meta.url).href;
const canMock = typeof mock.module === 'function';
if (canMock) mock.module(authUrl, { namedExports: { authMiddleware: async (request: { headers: Record<string, unknown>; user: unknown }) => {
  const raw = request.headers['x-test-user'];
  if (typeof raw !== 'string') throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão inválida.' });
  request.user = JSON.parse(raw);
} } });

const url = process.env.CLASSES_TEST_DATABASE_URL;
const as = (id: string, role = 'teacher') => ({ 'x-test-user': JSON.stringify({ id, emailVerified: true, role }) });

test('mensagens amigáveis: mapeiam códigos técnicos sem vazar detalhes internos', () => {
  const forbidden = mapDocumentError('Docling falhou; extração legada desativada: CLOUD_RUN_POLL_HTTP_403');
  assert.equal(forbidden.errorCode, 'CLOUD_RUN_POLL_HTTP_403');
  assert.match(forbidden.errorMessage, /serviço de processamento está indisponível/);
  assert.doesNotMatch(forbidden.errorMessage, /CLOUD_RUN|403|Docling/);
  // o worker grava o texto público em português, não o token
  const publicText = mapDocumentError('O Doc-chunker recusou a solicitação.');
  assert.equal(publicText.errorCode, 'DOC_CHUNKER_HTTP_ERROR'); assert.match(publicText.errorMessage, /indisponível/);
  assert.equal(mapDocumentError('A correlação da resposta do Doc-chunker diverge da solicitação.').errorCode, 'DOC_CHUNKER_REQUEST_ID_MISMATCH');
  assert.equal(mapDocumentError('DOC_CHUNKER_INVALID_JSON').errorCode, 'DOC_CHUNKER_INVALID_JSON');
  assert.equal(mapDocumentError('JOB_TIMEOUT').errorCode, 'JOB_TIMEOUT');
  assert.match(mapDocumentError('JOB_OUTPUT_TIMEOUT').errorMessage, /demorou/);
  assert.match(mapDocumentError('INVALID_PDF').errorMessage, /inválido/);
  assert.match(mapDocumentError('INPUT_TOO_LARGE').errorMessage, /grande demais/);
  assert.deepEqual(mapDocumentError('TypeError: x is undefined at /app/dist/worker.js:10'), { errorCode: 'PROCESSING_FAILED', errorMessage: 'Não foi possível processar o documento. Tente novamente.' });
  // o motivo que o worker já escreveu para o professor chega à listagem
  const password = 'Este arquivo está protegido por senha. Remova a senha e envie novamente.';
  assert.deepEqual(mapDocumentError(password), { errorCode: 'FILE_NOT_USABLE', errorMessage: password });
  assert.equal(mapDocumentError(`${password}\n    at /app/dist/x.js:1`).errorCode, 'PROCESSING_FAILED', 'texto com detalhe interno não passa');
  assert.deepEqual(mapDocumentError(null), { errorCode: 'PROCESSING_FAILED', errorMessage: 'Não foi possível processar o documento. Tente novamente.' });
});

test('avisos amigáveis de PARTIAL_SUCCESS não expõem tokens técnicos', () => {
  const coverage = mapDocumentWarning('Operacoes pendentes: ; Avisos: QUESTIONS_TEXT_COVERAGE_UNVERIFIED');
  assert.match(String(coverage), /Não foi possível confirmar que todas as questões/);
  assert.doesNotMatch(String(coverage), /QUESTIONS_|Operacoes|Avisos/);
  assert.equal(mapDocumentWarning('Avisos: QUESTIONS_TEXT_COVERAGE_UNVERIFIED, QUESTIONS_COVERAGE_REFERENCE_MISSING'), coverage, 'avisos equivalentes não repetem a frase');
  assert.equal(mapDocumentWarning('Avisos: FLASHCARDS_EMPTY'), 'Não encontramos conteúdo para gerar flashcards neste arquivo.');
  assert.match(String(mapDocumentWarning('Operacoes pendentes: GENERATE_FLASHCARDS; Avisos: ALGO_NOVO')), /processado parcialmente/);
  assert.equal(mapDocumentWarning(null), null);
});

test('reprocesso: contrato, autorização, limite atômico, 1 processamento ativo e listagem amigável (Postgres real)', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../lib/prisma.js');
  const { documentRoutes } = await import('../../routes/document.routes.js');
  const { contentReviewRoutes } = await import('../../routes/content-review.routes.js');
  const { setTaskQueueForTests } = await import('../../core/tasks/index.js');
  const enqueued: Array<{ queue: string; payload: unknown }> = [];
  let failEnqueue: Error | null = null;
  setTaskQueueForTests({ async enqueue(queue, payload) { if (failEnqueue) throw failEnqueue; enqueued.push({ queue, payload }); } });

  const id = randomUUID(); const now = new Date();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: now } });
  const other = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'O', email: `o-${id}@example.test`, username: `o-${id}`, area: 'x', pageSlug: `o-${id}`, termsAcceptedAt: now } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'M', status: 'PUBLISHED' } });
  const subject = await prisma.monitorSubject.create({ data: { monitorId: monitor.id, name: `S${id}`, position: 0 } });
  const mkDoc = (status: string, errorMessage: string | null = null) => prisma.monitorDocument.create({ data: { teacherId: teacher.id, monitorId: monitor.id, subjectId: subject.id, tag: 'KNOWLEDGE_BASE', originalName: `${status}.pdf`, storagePath: `p/${randomUUID()}.pdf`, mimeType: 'application/pdf', sizeBytes: 10, status, errorMessage } as never });
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(documentRoutes, { prefix: '/api/v1/monitors' });
  await app.register(contentReviewRoutes, { prefix: '/api/v1/monitors' });
  const post = (docId: string, headers?: Record<string, string>, monitorId = monitor.id) => app.inject({ method: 'POST', url: `/api/v1/monitors/${monitorId}/documents/${docId}/reprocess`, headers });
  const countOf = async (docId: string) => Number((await prisma.$queryRaw<Array<{ c: number }>>`SELECT reprocess_count AS c FROM monitor_documents WHERE id = ${docId}::uuid`)[0]!.c);
  const created: string[] = [];
  try {
    const failed = await mkDoc('FAILED', 'Docling falhou; extração legada desativada: CLOUD_RUN_POLL_HTTP_403'); created.push(failed.id);

    // autorização
    const noAuth = await post(failed.id); assert.equal(noAuth.statusCode, 401); assert.equal(noAuth.json().error.code, 'UNAUTHENTICATED');
    assert.equal((await post(failed.id, as(randomUUID(), 'student'))).statusCode, 403);
    const foreign = await post(failed.id, as(other.userId)); assert.equal(foreign.statusCode, 404); assert.equal(foreign.json().error.code, 'DOCUMENT_NOT_FOUND');
    assert.equal((await post(randomUUID(), as(teacher.userId))).statusCode, 404);
    assert.equal((await post('nao-uuid', as(teacher.userId))).statusCode, 404); // id inválido: 404, não 500
    assert.equal(enqueued.length, 0); assert.equal(await countOf(failed.id), 0);

    // listagem antes: contagem, limite, código e mensagem amigável
    const before = (await app.inject({ method: 'GET', url: `/api/v1/monitors/${monitor.id}/documents`, headers: as(teacher.userId) })).json().data.find((d: { id: string }) => d.id === failed.id);
    assert.deepEqual({ status: before.status, reprocessCount: before.reprocessCount, reprocessLimit: before.reprocessLimit, errorCode: before.errorCode }, { status: 'FAILED', reprocessCount: 0, reprocessLimit: 3, errorCode: 'CLOUD_RUN_POLL_HTTP_403' });
    assert.doesNotMatch(before.errorMessage, /CLOUD_RUN|Docling|403/); assert.match(before.errorMessage, /indisponível/);

    // sucesso 202
    const ok = await post(failed.id, as(teacher.userId)); assert.equal(ok.statusCode, 202, ok.body);
    const data = ok.json().data; assert.equal(data.id, failed.id); assert.equal(data.status, 'QUEUED'); assert.equal(data.reprocessCount, 1); assert.equal(data.reprocessLimit, 3); assert.ok(data.jobId);
    assert.equal(enqueued.length, 1); assert.equal(enqueued[0]!.queue, 'monitor-documents');
    const queuedRow = await prisma.monitorDocument.findUniqueOrThrow({ where: { id: failed.id } });
    assert.equal(queuedRow.status, 'QUEUED'); assert.equal(queuedRow.errorMessage, null);

    // documento ativo (QUEUED/PROCESSING) não reprocessa nem consome tentativa
    for (const active of ['QUEUED', 'PROCESSING']) {
      await prisma.monitorDocument.update({ where: { id: failed.id }, data: { status: active as never } });
      const res = await post(failed.id, as(teacher.userId)); assert.equal(res.statusCode, 409); assert.equal(res.json().error.code, 'DOCUMENT_ALREADY_PROCESSING');
    }
    assert.equal(await countOf(failed.id), 1); assert.equal(enqueued.length, 1);

    // limite: tentativas 2 e 3 passam; a 4ª recusa com 409 e nada é enfileirado
    for (const expected of [2, 3]) {
      await prisma.monitorDocument.update({ where: { id: failed.id }, data: { status: 'FAILED' } });
      const res = await post(failed.id, as(teacher.userId)); assert.equal(res.statusCode, 202); assert.equal(res.json().data.reprocessCount, expected);
    }
    await prisma.monitorDocument.update({ where: { id: failed.id }, data: { status: 'FAILED' } });
    const blocked = await post(failed.id, as(teacher.userId));
    assert.equal(blocked.statusCode, 409);
    assert.deepEqual(blocked.json().error, { code: 'REPROCESS_LIMIT_REACHED', message: 'Limite de tentativas atingido. Envie o arquivo novamente ou fale com o suporte.', details: null });
    assert.equal(enqueued.length, 3); assert.equal(await countOf(failed.id), 3);
    assert.equal((await prisma.monitorDocument.findUniqueOrThrow({ where: { id: failed.id } })).status, 'FAILED');

    // 5 cliques simultâneos: no máximo 1 processamento e nunca acima do limite
    const racing = await mkDoc('FAILED', 'JOB_TIMEOUT'); created.push(racing.id);
    const before2 = enqueued.length;
    const results = await Promise.all(Array.from({ length: 5 }, () => post(racing.id, as(teacher.userId))));
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [202, 409, 409, 409, 409]);
    assert.equal(enqueued.length - before2, 1); assert.equal(await countOf(racing.id), 1);

    // concorrência no limite: documento com 2 usos, 5 cliques → 1 sucesso (3º) e nunca 4
    const nearLimit = await mkDoc('FAILED'); created.push(nearLimit.id);
    await prisma.$executeRaw`UPDATE monitor_documents SET reprocess_count = 2 WHERE id = ${nearLimit.id}::uuid`;
    const resNear = await Promise.all(Array.from({ length: 5 }, () => post(nearLimit.id, as(teacher.userId))));
    assert.equal(resNear.filter((r) => r.statusCode === 202).length, 1); assert.equal(await countOf(nearLimit.id), 3);

    // falha COMPROVADA (fila recusou: PERMISSION_DENIED) devolve a tentativa e o doc volta a FAILED
    const flaky = await mkDoc('FAILED', 'INVALID_PDF'); created.push(flaky.id);
    failEnqueue = Object.assign(new Error('7 PERMISSION_DENIED'), { code: 7 });
    const refused = await post(flaky.id, as(teacher.userId)); assert.equal(refused.statusCode, 503); assert.equal(refused.json().error.code, 'REPROCESS_ENQUEUE_FAILED');
    const flakyRow = await prisma.monitorDocument.findUniqueOrThrow({ where: { id: flaky.id } });
    assert.equal(flakyRow.status, 'FAILED'); assert.equal(await countOf(flaky.id), 0);

    // falha AMBÍGUA (timeout: a tarefa pode ter sido criada) NÃO devolve a tentativa e mantém QUEUED (nenhum 2º processamento)
    failEnqueue = Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 });
    assert.equal((await post(flaky.id, as(teacher.userId))).statusCode, 503);
    const ambiguous = await prisma.monitorDocument.findUniqueOrThrow({ where: { id: flaky.id } });
    assert.equal(ambiguous.status, 'QUEUED'); assert.equal(await countOf(flaky.id), 1);
    failEnqueue = null;
    const again = await post(flaky.id, as(teacher.userId)); assert.equal(again.statusCode, 409); assert.equal(again.json().error.code, 'DOCUMENT_ALREADY_PROCESSING');
    assert.equal(await countOf(flaky.id), 1);

    // listagem: não-FAILED mantém errorMessage; FAILED com erro desconhecido recebe texto genérico
    const ready = await mkDoc('READY'); created.push(ready.id);
    const partial = await mkDoc('PARTIAL_SUCCESS', 'Operacoes pendentes: ; Avisos: QUESTIONS_TEXT_COVERAGE_UNVERIFIED'); created.push(partial.id);
    const ocr = await mkDoc('NEEDS_OCR'); created.push(ocr.id);
    const weird = await mkDoc('FAILED', 'TypeError: boom at /app/dist/x.js:1'); created.push(weird.id);
    const list = (await app.inject({ method: 'GET', url: `/api/v1/monitors/${monitor.id}/documents`, headers: as(teacher.userId) })).json().data as Array<Record<string, unknown>>;
    const byId = (docId: string) => list.find((d) => d.id === docId)!;
    assert.deepEqual({ code: byId(ready.id).errorCode, msg: byId(ready.id).errorMessage, count: byId(ready.id).reprocessCount }, { code: null, msg: null, count: 0 });
    assert.equal(byId(partial.id).errorCode, null); assert.doesNotMatch(String(byId(partial.id).errorMessage), /QUESTIONS_|Operacoes|Avisos/); assert.match(String(byId(partial.id).errorMessage), /Não foi possível confirmar/);
    assert.match(String(byId(ocr.id).errorMessage), /escaneado/); assert.equal(byId(ocr.id).errorCode, null);
    assert.equal(byId(weird.id).errorCode, 'PROCESSING_FAILED'); assert.equal(byId(weird.id).errorMessage, 'Não foi possível processar o documento. Tente novamente.');
    assert.equal(byId(failed.id).reprocessCount, 3); assert.equal(byId(failed.id).reprocessLimit, 3);
  } finally {
    setTaskQueueForTests(undefined);
    await app.close();
    await prisma.documentProcessingJob.deleteMany({ where: { documentId: { in: created } } });
    await prisma.monitorDocument.deleteMany({ where: { monitorId: monitor.id } });
    await prisma.monitor.delete({ where: { id: monitor.id } });
    await prisma.teacher.deleteMany({ where: { id: { in: [teacher.id, other.id] } } });
    await prisma.$disconnect();
  }
});

test('DOCUMENT_REPROCESS_LIMIT vazio usa o padrão 3 (não 0)', async () => {
  const saved = process.env.DOCUMENT_REPROCESS_LIMIT;
  process.env.DOCUMENT_REPROCESS_LIMIT = '';
  try {
    const { env } = await import(`../../config/env.js?empty-limit=${Date.now()}`);
    assert.equal(env.DOCUMENT_REPROCESS_LIMIT, 3);
  } finally { if (saved === undefined) delete process.env.DOCUMENT_REPROCESS_LIMIT; else process.env.DOCUMENT_REPROCESS_LIMIT = saved; }
});
