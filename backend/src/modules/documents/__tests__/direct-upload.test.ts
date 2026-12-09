import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { AppError } from '../../../core/errors/app-error.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { DOCUMENT_MULTIPART_MAX_BYTES, DOCUMENT_UPLOAD_MAX_BYTES } from '../../../config/document-upload-limits.js';
import { DirectUploadService, type DirectUploadDeps } from '../direct-upload.service.js';

const USER = '11111111-1111-4111-8111-111111111111'; const OTHER = '22222222-2222-4222-8222-222222222222';
const MONITOR = '33333333-3333-4333-8333-333333333333'; const SUBJECT = '44444444-4444-4444-8444-444444444444'; const TOPIC = '55555555-5555-4555-8555-555555555555';
const MB = 1024 * 1024;

function build(overrides: { sizes?: Map<string, number>; types?: Map<string, string>; scope?: boolean; now?: { value: Date }; enqueueError?: Error } = {}) {
  const sizes = overrides.sizes ?? new Map<string, number>(); const removed: string[] = []; const enqueued: string[] = []; const created = new Map<string, Record<string, unknown>>(); const signed: string[] = [];
  const types = overrides.types ?? new Map<string, string>();
  const clock = overrides.now ?? { value: new Date('2026-12-09T12:00:00Z') };
  const deps: DirectUploadDeps = {
    secret: 'segredo-de-teste', now: () => clock.value,
    storage: {
      async createSignedUploadUrl(path) { signed.push(path); return { signedUrl: `https://storage.example.test/upload/sign/${path}?token=t`, token: 't' }; },
      async getObject(path) { const size = sizes.get(path); return size === undefined ? null : { size, contentType: types.get(path) ?? 'application/pdf' }; },
      async remove(path) { removed.push(path); sizes.delete(path); },
    },
    repository: {
      async findScope(userId) { return overrides.scope === false || userId !== USER ? null : { teacherId: 'teacher-1' }; },
      async createFromStoredObject(input) { const existing = created.get(input.documentId); if (existing) return existing as never; const row = { id: input.documentId, status: 'QUEUED', ...input }; created.set(input.documentId, row); return row; },
    },
    enqueue: async (id) => { if (overrides.enqueueError) throw overrides.enqueueError; enqueued.push(id); },
  };
  return { service: new DirectUploadService(deps), types, sizes, removed, enqueued, created, signed, clock };
}
const request = (size: number, mimeType = 'application/pdf') => ({ subjectId: SUBJECT, topicId: TOPIC, tag: 'knowledge' as const, fileName: 'Apostila grande.pdf', mimeType, sizeBytes: size });
const rejects = (promise: Promise<unknown>, code: string, status: number) => assert.rejects(promise, (error) => error instanceof AppError && error.code === code && error.statusCode === status);

test('limite único: 50 MiB no upload direto e 30 MiB no multipart (abaixo do corte de ~32 MiB do Cloud Run)', () => {
  assert.equal(DOCUMENT_UPLOAD_MAX_BYTES, 50 * MB);
  assert.ok(DOCUMENT_MULTIPART_MAX_BYTES < 32 * MB);
});

test('URL assinada: caminho do dono/monitor/matéria, tipo e tamanho no ticket, expira em 15 min', async () => {
  const { service, signed } = build();
  const result = await service.createUpload(USER, MONITOR, request(45 * MB));
  assert.equal(result.upload.method, 'PUT'); assert.equal(result.upload.contentType, 'application/pdf');
  assert.equal(result.maxBytes, 50 * MB);
  assert.equal(signed.length, 1);
  assert.match(signed[0]!, new RegExp(`^teacher-1/${MONITOR}/${SUBJECT}/${TOPIC}/${result.documentId}-Apostila_grande\\.pdf$`));
  assert.equal(result.upload.path, signed[0]);
  assert.equal(result.expiresAt, '2026-12-09T12:15:00.000Z');
});

test('acima do limite é recusado com JSON claro (413) e nada é assinado; 33 MB e 49 MB passam', async () => {
  const { service, signed } = build();
  await rejects(service.createUpload(USER, MONITOR, request(51 * MB)), 'DOCUMENT_TOO_LARGE', 413);
  await assert.rejects(service.createUpload(USER, MONITOR, request(51 * MB)), (error) => error instanceof AppError && /51 MB.*50 MB/.test(error.publicMessage));
  assert.equal(signed.length, 0);
  await service.createUpload(USER, MONITOR, request(33 * MB)); await service.createUpload(USER, MONITOR, request(49 * MB));
  assert.equal(signed.length, 2);
});

test('tipo não suportado e escopo de outro dono são recusados', async () => {
  const { service } = build();
  await rejects(service.createUpload(USER, MONITOR, request(MB, 'application/zip')), 'UNSUPPORTED_DOCUMENT_TYPE', 415);
  await rejects(service.createUpload(OTHER, MONITOR, request(MB)), 'DOCUMENT_SCOPE_NOT_FOUND', 404);
});

test('confirmação de upload inexistente é recusada (404) e não cria documento nem enfileira', async () => {
  const { service, created, enqueued } = build();
  const { ticket } = await service.createUpload(USER, MONITOR, request(10 * MB));
  await rejects(service.confirmUpload(USER, MONITOR, ticket), 'UPLOAD_NOT_FOUND', 404);
  assert.equal(created.size, 0); assert.equal(enqueued.length, 0);
});

test('confirmação com ticket adulterado, de outro usuário ou de outro monitor é recusada', async () => {
  const { service, sizes } = build();
  const { ticket, upload } = await service.createUpload(USER, MONITOR, request(10 * MB));
  sizes.set(upload.path, 10 * MB);
  await rejects(service.confirmUpload(USER, MONITOR, `${ticket}x`), 'INVALID_UPLOAD_TICKET', 400);
  const [body] = ticket.split('.'); const forged = JSON.parse(Buffer.from(body!, 'base64url').toString()); forged.size = 1;
  await rejects(service.confirmUpload(USER, MONITOR, `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${ticket.split('.')[1]}`), 'INVALID_UPLOAD_TICKET', 400);
  await rejects(service.confirmUpload(OTHER, MONITOR, ticket), 'FORBIDDEN', 403);
  await rejects(service.confirmUpload(USER, '66666666-6666-4666-8666-666666666666', ticket), 'FORBIDDEN', 403);
  await rejects(service.confirmUpload(USER, MONITOR, 'lixo'), 'INVALID_UPLOAD_TICKET', 400);
});

test('ticket expirado é recusado (410)', async () => {
  const clock = { value: new Date('2026-12-09T12:00:00Z') };
  const { service, sizes } = build({ now: clock });
  const { ticket, upload } = await service.createUpload(USER, MONITOR, request(MB)); sizes.set(upload.path, MB);
  clock.value = new Date('2026-12-09T12:16:00Z');
  await rejects(service.confirmUpload(USER, MONITOR, ticket), 'UPLOAD_TICKET_EXPIRED', 410);
});

test('objeto maior que o limite ou com tamanho diferente do informado é removido do Storage', async () => {
  const a = build();
  const first = await a.service.createUpload(USER, MONITOR, request(10 * MB)); a.sizes.set(first.upload.path, 60 * MB);
  await rejects(a.service.confirmUpload(USER, MONITOR, first.ticket), 'DOCUMENT_TOO_LARGE', 413);
  assert.deepEqual(a.removed, [first.upload.path]); assert.equal(a.created.size, 0);
  const b = build();
  const second = await b.service.createUpload(USER, MONITOR, request(10 * MB)); b.sizes.set(second.upload.path, 20 * MB);
  await rejects(b.service.confirmUpload(USER, MONITOR, second.ticket), 'UPLOAD_SIZE_MISMATCH', 400);
  assert.deepEqual(b.removed, [second.upload.path]);
});

test('confirmação válida cria o documento QUEUED e enfileira uma vez; repetir é idempotente', async () => {
  const { service, sizes, enqueued, created } = build();
  const { ticket, upload, documentId } = await service.createUpload(USER, MONITOR, request(45 * MB)); sizes.set(upload.path, 45 * MB);
  const document = await service.confirmUpload(USER, MONITOR, ticket);
  assert.equal(document.id, documentId); assert.equal(document.status, 'QUEUED');
  assert.equal(created.get(documentId)!.sizeBytes, 45 * MB); assert.equal(created.get(documentId)!.teacherId, 'teacher-1'); assert.equal(created.get(documentId)!.mimeType, 'application/pdf');
  const again = await service.confirmUpload(USER, MONITOR, ticket);
  assert.equal(again.id, documentId); assert.equal(created.size, 1);
  assert.ok(enqueued.every((id) => id === documentId));
});

test('falha ao enfileirar vira 503 e o ticket pode ser confirmado de novo', async () => {
  const state = build({ enqueueError: new Error('fila fora') });
  const { ticket, upload } = await state.service.createUpload(USER, MONITOR, request(MB)); state.sizes.set(upload.path, MB);
  await rejects(state.service.confirmUpload(USER, MONITOR, ticket), 'DOCUMENT_QUEUE_UNAVAILABLE', 503);
  assert.equal(state.created.size, 1, 'o registro já existe; a reconfirmação o reaproveita');
});

test('rotas devolvem JSON claro: 413 acima do limite, 400 em validação, 404 sem upload', async () => {
  const { DocumentController } = await import('../../../controllers/document.controller.js');
  const { service, sizes } = build();
  const controller = new DocumentController({} as never, undefined, service);
  const app = Fastify(); app.setErrorHandler(createErrorHandler());
  app.addHook('onRequest', async (req) => { (req as unknown as { user: unknown }).user = { id: USER, role: 'teacher' }; });
  app.post('/:monitorId/documents/upload-url', controller.createDirectUpload.bind(controller) as never);
  app.post('/:monitorId/documents/confirm', controller.confirmDirectUpload.bind(controller) as never);
  const big = await app.inject({ method: 'POST', url: `/${MONITOR}/documents/upload-url`, payload: request(60 * MB) });
  assert.equal(big.statusCode, 413); assert.equal(big.json().error.code, 'DOCUMENT_TOO_LARGE'); assert.match(big.json().error.message, /60 MB.*50 MB/);
  const invalid = await app.inject({ method: 'POST', url: `/${MONITOR}/documents/upload-url`, payload: { fileName: 'a.pdf' } });
  assert.equal(invalid.statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: `/${MONITOR}/documents/upload-url`, payload: request(33 * MB) });
  assert.equal(ok.statusCode, 201); assert.equal(ok.json().data.maxBytes, 50 * MB);
  const missing = await app.inject({ method: 'POST', url: `/${MONITOR}/documents/confirm`, payload: { ticket: ok.json().data.ticket } });
  assert.equal(missing.statusCode, 404); assert.equal(missing.json().error.code, 'UPLOAD_NOT_FOUND');
  sizes.set(ok.json().data.upload.path, 33 * MB);
  const done = await app.inject({ method: 'POST', url: `/${MONITOR}/documents/confirm`, payload: { ticket: ok.json().data.ticket } });
  assert.equal(done.statusCode, 201);
  await app.close();
});

test('tipo real diferente do declarado é removido e recusado com 415; parâmetros e caixa são ignorados', async () => {
  const { service, sizes, types, removed, created, enqueued } = build();
  const bad = await service.createUpload(USER, MONITOR, request(MB)); sizes.set(bad.upload.path, MB); types.set(bad.upload.path, 'application/zip');
  await rejects(service.confirmUpload(USER, MONITOR, bad.ticket), 'UNSUPPORTED_DOCUMENT_TYPE', 415);
  assert.deepEqual(removed, [bad.upload.path]); assert.equal(created.size, 0); assert.equal(enqueued.length, 0);
  const ok = await service.createUpload(USER, MONITOR, request(MB)); sizes.set(ok.upload.path, MB); types.set(ok.upload.path, 'Application/PDF; charset=binary');
  assert.equal((await service.confirmUpload(USER, MONITOR, ok.ticket)).id, ok.documentId);
});

test('createOrExisting: P2002 de confirmação simultânea devolve o registro existente; outros erros propagam', async () => {
  const { createOrExisting } = await import('../create-or-existing.js');
  let stored: { id: string } | null = null; let creates = 0;
  const create = async () => { creates += 1; await new Promise((r) => setTimeout(r, 5)); if (stored) throw Object.assign(new Error('unique'), { code: 'P2002' }); stored = { id: 'doc-1' }; return stored; };
  const find = async () => stored;
  const [a, b] = await Promise.all([createOrExisting(create, find), createOrExisting(create, find)]);
  assert.equal(creates, 2); assert.equal(a.id, 'doc-1'); assert.equal(b.id, 'doc-1');
  await assert.rejects(createOrExisting(async () => { throw new Error('outro'); }, find), /outro/);
  await assert.rejects(createOrExisting(async () => { throw Object.assign(new Error('u'), { code: 'P2002' }); }, async () => null), /u/);
});
