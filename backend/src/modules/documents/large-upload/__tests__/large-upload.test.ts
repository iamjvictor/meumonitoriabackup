import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../../../../core/errors/app-error.js';
import { DOCUMENT_UPLOAD_MAX_BYTES, resolveLargeUploadConfig, type LargeUploadConfig } from '../../../../config/document-upload-limits.js';
import { DirectUploadService, type DirectUploadDeps } from '../../direct-upload.service.js';
import { formatForMime } from '../../conversion/document-formats.js';
import { FakeOriginalStorage, sha256, syntheticPdf } from './fakes.js';

const USER = '11111111-1111-4111-8111-111111111111'; const OTHER = '22222222-2222-4222-8222-222222222222';
const MONITOR = '33333333-3333-4333-8333-333333333333'; const SUBJECT = '44444444-4444-4444-8444-444444444444';
const MB = 1024 * 1024;
const largeConfig = (over: Partial<LargeUploadConfig> = {}): LargeUploadConfig => ({ enabled: true, maxBytes: 200 * MB, ticketTtlMs: 24 * 60 * 60_000, bucket: 'originais-teste', allowQuestions: false, conversion: true, ...over });

function build(opts: { large?: Partial<LargeUploadConfig> | false; scope?: boolean; enqueueError?: Error; readingCopyError?: boolean } = {}) {
  const storage = new FakeOriginalStorage();
  const clock = { value: new Date('2026-12-22T12:00:00Z') };
  const created = new Map<string, Record<string, any>>(); const enqueued: string[] = []; const scheduled: string[] = []; const events: string[] = []; const reads = { findById: 0 };
  const single = { signed: [] as string[] };
  const deps: DirectUploadDeps = {
    secret: 'segredo-de-teste', now: () => clock.value,
    storage: { async createSignedUploadUrl(path) { single.signed.push(path); return { signedUrl: `https://supabase.example.test/${path}`, token: 't' }; }, async getObject() { return null; }, async remove() {} },
    repository: {
      async findScope(userId) { return opts.scope === false || userId !== USER ? null : { teacherId: 'teacher-1' }; },
      async createFromStoredObject(input) { const existing = created.get(input.documentId); if (existing) return existing as never; const row = { id: input.documentId, status: 'QUEUED', ...input }; created.set(input.documentId, row); return row; },
      async findById(id) { reads.findById++; return (created.get(id) as never) ?? null; },
    },
    enqueue: async (id) => { if (opts.enqueueError) throw opts.enqueueError; enqueued.push(id); },
    ...(opts.large === false ? {} : { large: { config: largeConfig(opts.large), storage } }),
    scheduleReadingCopy: async (id) => { if (opts.readingCopyError) throw new Error('fila fora'); scheduled.push(id); },
    onEvent: (event, fields) => { events.push(event); assert.ok(!JSON.stringify(fields).includes('Livro'), 'nome do arquivo não pode ir para log'); },
  };
  return { service: new DirectUploadService(deps), storage, clock, created, enqueued, scheduled, events, reads, single };
}
const request = (size: number, over: Record<string, unknown> = {}) => ({ subjectId: SUBJECT, tag: 'knowledge' as const, fileName: 'Livro grande.pdf', mimeType: 'application/pdf', sizeBytes: size, ...over });
const rejects = (promise: Promise<unknown>, code: string, status: number) => assert.rejects(promise, (e) => e instanceof AppError && e.code === code && e.statusCode === status);

test('flag desligada: PDF acima de 50 MiB continua recusado com a mensagem de sempre (critério 9)', async () => {
  const { service, storage } = build({ large: false });
  await assert.rejects(service.createUpload(USER, MONITOR, request(120 * MB)), (e) => e instanceof AppError && e.statusCode === 413 && /120 MB.*50 MB/.test(e.publicMessage));
  assert.equal(storage.sessions.length, 0);
});

test('flag desligada: 40 MB segue o caminho antigo (URL assinada do Supabase), sem tocar no GCS', async () => {
  const { service, storage, single } = build({ large: false });
  const result = await service.createUpload(USER, MONITOR, request(40 * MB));
  assert.equal(result.uploadMode, 'single'); assert.equal(result.maxBytes, 50 * MB); assert.equal(single.signed.length, 1);
  assert.equal('maxBytesByType' in result, false); assert.equal(storage.sessions.length, 0);
});

test('flag ligada sem bucket não ativa nada (nunca assina sessão sem destino)', () => {
  assert.equal(resolveLargeUploadConfig({ LARGE_DOCUMENT_UPLOAD_ENABLED: 'true' }).enabled, false);
  const ok = resolveLargeUploadConfig({ LARGE_DOCUMENT_UPLOAD_ENABLED: 'true', DOCUMENT_ORIGINALS_BUCKET: 'b' });
  assert.equal(ok.enabled, true); assert.equal(ok.maxBytes, 200 * MB);
  assert.equal(resolveLargeUploadConfig({ DOCUMENT_ORIGINALS_BUCKET: 'b' }).enabled, false);
  assert.equal(resolveLargeUploadConfig({ LARGE_DOCUMENT_UPLOAD_ENABLED: 'true', DOCUMENT_ORIGINALS_BUCKET: 'b', LARGE_DOCUMENT_UPLOAD_MAX_BYTES: '10' }).maxBytes, DOCUMENT_UPLOAD_MAX_BYTES);
});

test('flag ligada: até 50 MiB segue no fluxo atual; acima vira sessão retomável com chave opaca e origem do CORS', async () => {
  const { service, storage, single } = build();
  const small = await service.createUpload(USER, MONITOR, request(50 * MB));
  assert.equal(small.uploadMode, 'single'); assert.equal(single.signed.length, 1); assert.equal(storage.sessions.length, 0);
  const big = await service.createUpload(USER, MONITOR, request(130 * MB), 'https://www.meumonitoria.com.br');
  assert.equal(big.uploadMode, 'resumable'); assert.equal(big.maxBytes, 200 * MB);
  assert.deepEqual((big as any).maxBytesByType, { pdf: 200 * MB, other: 100 * MB });
  assert.equal(big.upload.chunkSize! % (256 * 1024), 0);
  assert.equal(storage.sessions.length, 1); assert.equal(storage.sessions[0]!.origin, 'https://www.meumonitoria.com.br'); assert.equal(storage.sessions[0]!.contentType, 'application/pdf');
  assert.match(storage.sessions[0]!.key, new RegExp(`^originals/teacher-1/${big.documentId}/[0-9a-f-]{36}\\.pdf$`));
  assert.ok(!storage.sessions[0]!.key.toLowerCase().includes('livro'), 'chave não carrega o nome do arquivo');
  assert.equal(big.expiresAt, '2026-12-23T12:00:00.000Z');
});

test('piso configurável: livro leve entra no caminho de livros; questões e DOCX do mesmo tamanho não', async () => {
  const env = { LARGE_DOCUMENT_UPLOAD_ENABLED: 'true', DOCUMENT_ORIGINALS_BUCKET: 'b' };
  assert.equal(resolveLargeUploadConfig(env).minBytes, 50 * MB);
  assert.equal(resolveLargeUploadConfig({ ...env, LARGE_DOCUMENT_UPLOAD_MIN_BYTES: String(10 * MB) }).minBytes, 10 * MB);
  assert.equal(resolveLargeUploadConfig({ ...env, LARGE_DOCUMENT_UPLOAD_MIN_BYTES: String(90 * MB) }).minBytes, 50 * MB, 'nunca deixa um intervalo sem caminho');
  const { service } = build({ large: { minBytes: 10 * MB } });
  const mode = async (size: number, over = {}) => (await service.createUpload(USER, MONITOR, request(size, over))).uploadMode;
  assert.equal(await mode(26 * MB), 'resumable');
  assert.equal(await mode(10 * MB), 'single');
  assert.equal(await mode(26 * MB, { tag: 'questions' }), 'single');
  assert.equal(await mode(26 * MB, { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'single');
});

test('teto: 200 MB passa, 201 MB é recusado; DOCX vai até 100 MB; questões grandes são recusadas com mensagem clara', async () => {
  const { service } = build();
  await service.createUpload(USER, MONITOR, request(200 * MB));
  await assert.rejects(service.createUpload(USER, MONITOR, request(201 * MB)), (e) => e instanceof AppError && e.statusCode === 413 && /201 MB.*200 MB/.test(e.publicMessage));
  await assert.rejects(service.createUpload(USER, MONITOR, request(101 * MB, { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })), (e) => e instanceof AppError && e.statusCode === 413 && /100 MB/.test(e.publicMessage));
  await assert.rejects(service.createUpload(USER, MONITOR, request(80 * MB, { tag: 'questions', topicId: '55555555-5555-4555-8555-555555555555' })), (e) => e instanceof AppError && e.code === 'LARGE_DOCUMENT_TAG_UNSUPPORTED' && e.statusCode === 422 && /material de estudo/.test(e.publicMessage));
  const permissive = build({ large: { allowQuestions: true } });
  assert.equal((await permissive.service.createUpload(USER, MONITOR, request(80 * MB, { tag: 'questions', topicId: '55555555-5555-4555-8555-555555555555' }))).uploadMode, 'resumable');
});

test('escopo de outro professor: recusado antes de abrir qualquer sessão', async () => {
  const { service, storage } = build({ scope: false });
  await rejects(service.createUpload(USER, MONITOR, request(130 * MB)), 'DOCUMENT_SCOPE_NOT_FOUND', 404);
  assert.equal(storage.sessions.length, 0);
});

async function uploadedExact(content: Buffer, over: { contentType?: string; mimeType?: string; large?: Partial<LargeUploadConfig> } = {}) {
  const ctx = build({ large: { ...over.large } });
  const config = largeConfig(over.large);
  // Declara o tamanho real: para ficar acima de 50 MiB sem alocar, baixamos o limite do fluxo simples só neste teste.
  const session = await (ctx.service as any).createResumable({ format: formatForMime(over.mimeType ?? 'application/pdf'), userId: USER, monitorId: MONITOR, input: request(content.length, over.mimeType ? { mimeType: over.mimeType, fileName: 'Livro grande.pptx' } : {}), documentId: '99999999-9999-4999-8999-999999999999', teacherId: 'teacher-1', origin: undefined, large: { config, storage: ctx.storage } });
  ctx.storage.put(session.upload.path, content, over.contentType ?? 'application/pdf');
  return { ...ctx, session, content };
}

test('confirmação: confere tamanho, tipo e %PDF-, grava referência v1 com sha256 e geração, enfileira e agenda a cópia de leitura', async () => {
  const content = syntheticPdf('', 5000);
  const { service, created, enqueued, scheduled, storage, session } = await uploadedExact(content);
  const doc = await service.confirmUpload(USER, MONITOR, session.ticket);
  const row = created.get(session.documentId)!;
  assert.equal(doc.id, session.documentId); assert.deepEqual(enqueued, [session.documentId]); assert.deepEqual(scheduled, [session.documentId]);
  const generation = storage.objects.get(session.upload.path)!.generation;
  assert.deepEqual(row.original, { version: 'document-original-ref/v1', provider: 'gcs', bucket: 'originais-teste', objectKey: session.upload.path, generation, sizeBytes: content.length, sha256: sha256(content), crc32c: 'AAAAAA==', contentType: 'application/pdf' });
  assert.match(row.storagePath, new RegExp(`^teacher-1/${MONITOR}/${SUBJECT}/whole-subject/${session.documentId}-Livro_grande\\.pdf$`), 'storagePath aponta para a cópia de leitura');
  assert.equal(row.sizeBytes, content.length); assert.equal(row.mimeType, 'application/pdf');
  assert.equal(storage.objects.size, 1, 'o original continua único');
});

test('confirmação idempotente: repetir devolve o mesmo documento, não relê o arquivo e não duplica o registro', async () => {
  const { service, created, storage, reads, session } = await uploadedExact(syntheticPdf('', 5000));
  const first = await service.confirmUpload(USER, MONITOR, session.ticket);
  let streamed = 0; const original = storage.readStream.bind(storage); storage.readStream = (k, g) => { streamed++; return original(k, g); };
  const second = await service.confirmUpload(USER, MONITOR, session.ticket);
  assert.equal(second.id, first.id); assert.equal(created.size, 1); assert.equal(streamed, 0); assert.ok(reads.findById >= 2);
});

test('confirmação antes do fim do envio: 404 claro (o front retoma) e nada é apagado', async () => {
  const { service, session, storage } = await uploadedExact(syntheticPdf());
  storage.objects.clear();
  await rejects(service.confirmUpload(USER, MONITOR, session.ticket), 'UPLOAD_NOT_FOUND', 404);
});

test('ticket de outro professor/monitor, adulterado ou expirado é recusado e não apaga o objeto', async () => {
  const { service, session, storage, clock } = await uploadedExact(syntheticPdf());
  await rejects(service.confirmUpload(OTHER, MONITOR, session.ticket), 'FORBIDDEN', 403);
  await rejects(service.confirmUpload(USER, '66666666-6666-4666-8666-666666666666', session.ticket), 'FORBIDDEN', 403);
  const [body, sig] = session.ticket.split('.'); const forged = JSON.parse(Buffer.from(body!, 'base64url').toString()); forged.path = 'originals/teacher-2/x/y.pdf';
  await rejects(service.confirmUpload(USER, MONITOR, `${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`), 'INVALID_UPLOAD_TICKET', 400);
  clock.value = new Date('2026-12-24T00:00:00Z');
  await rejects(service.confirmUpload(USER, MONITOR, session.ticket), 'UPLOAD_TICKET_EXPIRED', 410);
  assert.equal(storage.objects.size, 1); assert.deepEqual(storage.deleted, []);
});

test('escopo conferido de novo na confirmação (matéria removida ou de outro dono)', async () => {
  const ctx = await uploadedExact(syntheticPdf());
  (ctx.service as any).deps.repository.findScope = async () => null;
  await rejects(ctx.service.confirmUpload(USER, MONITOR, ctx.session.ticket), 'DOCUMENT_SCOPE_NOT_FOUND', 404);
  assert.equal(ctx.storage.objects.size, 1);
});

test('arquivo recusado é apagado do bucket: não é PDF, truncado, tipo diferente, tamanho diferente, acima do teto', async () => {
  const cases: Array<[string, Buffer, string, number, { contentType?: string; large?: Partial<LargeUploadConfig> }?]> = [
    ['não é PDF', Buffer.from('MZ\x90\x00 isto nao e um pdf %%EOF'.padEnd(200, 'x')), 'INVALID_PDF', 422],
    ['truncado', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(9000, 0x41)]), 'PDF_INCOMPLETE', 422],
    ['tipo diferente', syntheticPdf(), 'UNSUPPORTED_DOCUMENT_TYPE', 415, { contentType: 'text/plain' }],
    ['acima do teto', syntheticPdf('', 3000), 'DOCUMENT_TOO_LARGE', 413, { large: { maxBytes: 50 * MB } }],
  ];
  for (const [name, content, code, status, over] of cases) {
    const ctx = await uploadedExact(content, over ?? {});
    if (name === 'acima do teto') (ctx.service as any).deps.large.config.maxBytes = 100;
    await assert.rejects(ctx.service.confirmUpload(USER, MONITOR, ctx.session.ticket), (e) => e instanceof AppError && e.code === code && e.statusCode === status, name);
    assert.equal(ctx.storage.objects.size, 0, `${name}: objeto removido`); assert.equal(ctx.created.size, 0); assert.deepEqual(ctx.enqueued, []);
  }
  const ctx = await uploadedExact(syntheticPdf('', 100));
  ctx.storage.put(ctx.session.upload.path, syntheticPdf('', 7000)); // objeto com tamanho diferente do informado no ticket
  await rejects(ctx.service.confirmUpload(USER, MONITOR, ctx.session.ticket), 'UPLOAD_SIZE_MISMATCH', 400);
  assert.equal(ctx.storage.objects.size, 0);
});

test('só apaga a geração conferida: objeto trocado depois não é removido', async () => {
  const ctx = await uploadedExact(syntheticPdf('trailer\n<< /Encrypt 1 0 R >>\n'));
  const key = ctx.session.upload.path; const gen = ctx.storage.objects.get(key)!.generation;
  await ctx.storage.deleteGeneration(key, 'outra-geracao');
  assert.ok(ctx.storage.objects.has(key)); await ctx.storage.deleteGeneration(key, gen); assert.ok(!ctx.storage.objects.has(key));
});

test('falha na fila de processamento: 503 e o retry confirma sem duplicar; falha na cópia de leitura não derruba a confirmação', async () => {
  const flaky = await uploadedExact(syntheticPdf());
  (flaky.service as any).deps.enqueue = async () => { throw new Error('fila fora'); };
  await rejects(flaky.service.confirmUpload(USER, MONITOR, flaky.session.ticket), 'DOCUMENT_QUEUE_UNAVAILABLE', 503);
  (flaky.service as any).deps.enqueue = async (id: string) => { flaky.enqueued.push(id); };
  await flaky.service.confirmUpload(USER, MONITOR, flaky.session.ticket);
  assert.equal(flaky.created.size, 1); assert.equal(flaky.enqueued.length, 1);
  const copy = await uploadedExact(syntheticPdf());
  (copy.service as any).deps.scheduleReadingCopy = async () => { throw new Error('fila fora'); };
  await copy.service.confirmUpload(USER, MONITOR, copy.session.ticket);
  assert.ok(copy.events.includes('document.reading_copy_schedule_failed'));
});

test('flag desligada depois de emitir o ticket: confirmação responde 503 claro, sem apagar o original', async () => {
  const ctx = await uploadedExact(syntheticPdf());
  (ctx.service as any).deps.large = undefined;
  await rejects(ctx.service.confirmUpload(USER, MONITOR, ctx.session.ticket), 'LARGE_UPLOAD_UNAVAILABLE', 503);
  assert.equal(ctx.storage.objects.size, 1);
});


test('PDF protegido é aceito sem hash: o worker abre a proteção antes de ler', async () => {
  const ctx = await uploadedExact(syntheticPdf('trailer\n<< /Encrypt 12 0 R /Root 1 0 R >>\n'));
  await ctx.service.confirmUpload(USER, MONITOR, ctx.session.ticket);
  assert.equal(ctx.created.get(ctx.session.documentId)!.original.sha256, null);
  assert.equal(ctx.enqueued.length, 1);
});

const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
test('slides e fotos: qualquer tamanho vai para o bucket de originais; só como material de estudo e só com a flag', async () => {
  const { service, storage, single } = build();
  assert.equal((await service.createUpload(USER, MONITOR, request(2 * MB, { mimeType: PPTX, fileName: 'Aula.pptx' }))).uploadMode, 'resumable');
  assert.match(storage.sessions[0]!.key, /\.pptx$/); assert.equal(storage.sessions[0]!.contentType, PPTX); assert.equal(single.signed.length, 0);
  assert.equal((await service.createUpload(USER, MONITOR, request(1 * MB, { mimeType: 'image/jpeg' }))).uploadMode, 'resumable');
  await rejects(service.createUpload(USER, MONITOR, request(2 * MB, { mimeType: PPTX, tag: 'questions', topicId: SUBJECT })), 'DOCUMENT_TYPE_TAG_UNSUPPORTED', 415);
  await rejects(service.createUpload(USER, MONITOR, request(2 * MB, { mimeType: 'video/mp4' })), 'UNSUPPORTED_DOCUMENT_TYPE', 415);
  await rejects(build({ large: false }).service.createUpload(USER, MONITOR, request(2 * MB, { mimeType: PPTX })), 'UNSUPPORTED_DOCUMENT_TYPE', 415);
});

test('confirmação de slide: guarda sem hash, com a cópia de leitura em .pdf e sem agendar a cópia; arquivo falso é apagado', async () => {
  const zip = Buffer.concat([Buffer.from('PK\u0003\u0004', 'latin1'), Buffer.alloc(3000)]);
  const ok = await uploadedExact(zip, { mimeType: PPTX, contentType: PPTX });
  await ok.service.confirmUpload(USER, MONITOR, ok.session.ticket);
  const row = ok.created.get(ok.session.documentId)!;
  assert.equal(row.original.sha256, null); assert.match(row.storagePath, /\.pptx\.pdf$/); assert.equal(row.mimeType, PPTX); assert.deepEqual(ok.scheduled, []);
  const fake = await uploadedExact(Buffer.from('<html>'.padEnd(300, ' ')), { mimeType: PPTX, contentType: PPTX });
  await rejects(fake.service.confirmUpload(USER, MONITOR, fake.session.ticket), 'INVALID_DOCUMENT', 422);
  assert.equal(fake.storage.objects.size, 0);
});

test('sem o conversor ligado, tudo segue como antes: Word até 50 MB, sem slides, PDF protegido recusado', async () => {
  const { service } = build({ large: { conversion: false } });
  await rejects(service.createUpload(USER, MONITOR, request(2 * MB, { mimeType: PPTX })), 'UNSUPPORTED_DOCUMENT_TYPE', 415);
  await rejects(service.createUpload(USER, MONITOR, request(80 * MB, { mimeType: 'application/msword' })), 'DOCUMENT_TOO_LARGE', 413);
  const locked = await uploadedExact(syntheticPdf('trailer\n<< /Encrypt 12 0 R >>\n'), { large: { conversion: false } });
  await rejects(locked.service.confirmUpload(USER, MONITOR, locked.session.ticket), 'PDF_ENCRYPTED', 422);
  assert.equal(locked.storage.objects.size, 0);
});
