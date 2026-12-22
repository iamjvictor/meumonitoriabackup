import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DirectUploadService } from '../../direct-upload.service.js';
import { resolveLargeUploadConfig } from '../../../../config/document-upload-limits.js';
import { createGcsDocumentOriginalStorage } from '../original-storage.js';
import { sha256, syntheticPdf } from './fakes.js';

// Roda contra o emulador local (fsouza/fake-gcs-server) com STORAGE_EMULATOR_HOST e DOCUMENT_ORIGINALS_BUCKET.
const emulatorReady = Boolean(process.env.STORAGE_EMULATOR_HOST && process.env.DOCUMENT_ORIGINALS_BUCKET);
const MB = 1024 * 1024;

test('adaptador GCS falha com mensagem clara sem bucket configurado', () => {
  assert.throws(() => createGcsDocumentOriginalStorage({}), /DOCUMENT_ORIGINALS_NOT_CONFIGURED/);
});

test('adaptador GCS recusa endpoint de emulador que não seja local', async () => {
  const storage = createGcsDocumentOriginalStorage({ DOCUMENT_ORIGINALS_BUCKET: 'b', STORAGE_EMULATOR_HOST: 'http://exemplo.invalid:4443' });
  await assert.rejects(storage.getMetadata('originals/a/b/c.pdf'), /DOCUMENT_ORIGINALS_ENDPOINT_INVALID/);
});

test('chave de objeto insegura é recusada (.. , barra inicial, vazio)', async () => {
  const storage = createGcsDocumentOriginalStorage({ DOCUMENT_ORIGINALS_BUCKET: 'b', STORAGE_EMULATOR_HOST: 'http://127.0.0.1:1' });
  for (const key of ['../x', '/abs', 'a//b', '']) await assert.rejects(storage.getMetadata(key), /DOCUMENT_ORIGINALS_KEY_INVALID/);
});

test('emulador: sessão retomável, leitura por geração, intervalo, metadados, listagem e remoção por geração', { skip: !emulatorReady }, async () => {
  const storage = createGcsDocumentOriginalStorage(process.env);
  const key = `originals/teacher-t/${randomUUID()}/${randomUUID()}.pdf`;
  const content = syntheticPdf('', 3 * 256 * 1024 + 123);
  const session = await storage.createResumableSession(key, 'application/pdf', 'http://localhost:3000');
  // A retomada por blocos (308/Content-Range) não é implementada pelo fake-gcs-server: só o GCS real prova isso.
  const put = await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: content });
  assert.ok(put.status === 200 || put.status === 201);

  const meta = (await storage.getMetadata(key))!;
  assert.equal(meta.sizeBytes, content.length); assert.equal(meta.contentType, 'application/pdf'); assert.match(meta.generation, /^\d+$/);
  assert.deepEqual(await storage.readRange(key, meta.generation, 0, 4), Buffer.from('%PDF-'));
  const chunks: Buffer[] = []; for await (const c of storage.readStream(key, meta.generation)) chunks.push(c as Buffer);
  assert.equal(sha256(Buffer.concat(chunks)), sha256(content));
  await storage.patchMetadata(key, meta.generation, { sha256: sha256(content) });
  const after = (await storage.getMetadata(key))!;
  assert.equal(after.customMetadata.sha256, sha256(content));
  const listed: string[] = []; for await (const item of storage.list('originals/teacher-t/')) listed.push(item.key);
  assert.ok(listed.includes(key));
  const dir = await mkdtemp(join(tmpdir(), 'gcs-dl-'));
  try { await storage.downloadToFile(key, after.generation, join(dir, 'o.pdf')); assert.equal(sha256(await readFile(join(dir, 'o.pdf'))), sha256(content)); } finally { await rm(dir, { recursive: true, force: true }); }
  await storage.deleteGeneration(key, '1'); assert.ok(await storage.getMetadata(key), 'geração errada não apaga');
  await storage.deleteGeneration(key, after.generation); assert.equal(await storage.getMetadata(key), null);
});

test('emulador: o serviço confirma um envio real ponta a ponta e grava a referência com sha256 e geração', { skip: !emulatorReady }, async () => {
  const storage = createGcsDocumentOriginalStorage(process.env);
  const config = { ...resolveLargeUploadConfig({ ...process.env, LARGE_DOCUMENT_UPLOAD_ENABLED: 'true' }) };
  const created: Array<Record<string, any>> = []; const enqueued: string[] = [];
  const service = new DirectUploadService({
    secret: 'segredo-de-teste', storage: { async createSignedUploadUrl() { throw new Error('não usado'); }, async getObject() { return null; }, async remove() {} },
    repository: { async findScope() { return { teacherId: 'teacher-e2e' }; }, async createFromStoredObject(i) { const row = { id: i.documentId, status: 'QUEUED', ...i }; created.push(row); return row; }, async findById(id) { return (created.find((r) => r.id === id) as never) ?? null; } },
    enqueue: async (id) => { enqueued.push(id); }, large: { config, storage },
  });
  const content = syntheticPdf('', 600 * 1024);
  const session = await (service as any).createResumable({ userId: 'u', monitorId: 'm', input: { subjectId: 's', tag: 'knowledge', fileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: content.length }, documentId: randomUUID(), teacherId: 'teacher-e2e', origin: undefined, large: { config, storage } });
  assert.equal((await fetch(session.upload.url, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: content })).ok, true);
  const doc = await service.confirmUpload('u', 'm', session.ticket);
  const again = await service.confirmUpload('u', 'm', session.ticket);
  assert.equal(doc.id, again.id); assert.equal(created.length, 1);
  const ref = created[0]!.original;
  assert.equal(ref.sha256, sha256(content)); assert.equal(ref.sizeBytes, content.length); assert.match(ref.generation, /^\d+$/);
  await storage.deleteGeneration(ref.objectKey, ref.generation);
});
