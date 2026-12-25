import assert from 'node:assert/strict';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { PERMANENT_MESSAGES } from '../../../core/tasks/permanent-errors.js';
import { isMissingObject } from '../document-pdf-preparation.runtime.js';
import { PermanentTaskError } from '../../../core/tasks/task-queue.js';
import { DocumentConversionError } from '../../../modules/documents/conversion/convert-to-pdf.js';
import { DocumentPdfPreparationService, type DocumentPdfPreparationDependencies, type PreparedOriginal } from '../document-pdf-preparation.service.js';

const PDF = Buffer.from('%PDF-1.7\nconteúdo\n%%EOF');
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const doc = (mimeType: string) => ({ id: 'doc-1', storagePath: 'prof/doc-1-aula', mimeType });

function setup(overrides: Partial<DocumentPdfPreparationDependencies> = {}) {
  const reading = new Map<string, Buffer>(); const objects = new Map<string, Buffer>();
  const references: Array<{ original: PreparedOriginal; converted: boolean }> = [];
  let conversions = 0;
  const service = new DocumentPdfPreparationService({
    readingStore: { async download(path) { return reading.get(path) ?? null; }, async upload(path, contents) { if (reading.has(path)) return false; reading.set(path, contents); return true; } },
    originals: () => ({
      bucket: 'originais',
      async getMetadata(key: string) { const value = objects.get(key); return value ? { bucket: 'originais', key, generation: '7', sizeBytes: value.length } : null; },
      async uploadFromFile(key: string, path: string) { objects.set(key, await readFile(path)); },
      async downloadToFile(key: string, _generation: string, destination: string) { await writeFile(destination, objects.get(key)!); },
    }) as never,
    references: { async setPdfOriginal(_id, original, converted) { references.push({ original, converted }); } },
    convert: async () => { conversions += 1; return PDF; },
    decrypt: async (input, output) => copyFile(input, output),
    ...overrides,
  });
  return { service, reading, objects, references, conversions: () => conversions };
}

test('Word é convertido uma vez só; a nova tentativa usa o PDF gravado', async () => {
  const s = setup();
  assert.deepEqual(Buffer.from(await s.service.toPdfBytes(doc(DOCX), Buffer.from('PK'))), PDF);
  assert.deepEqual(Buffer.from(await s.service.toPdfBytes(doc(DOCX), Buffer.from('PK'))), PDF);
  assert.equal(s.conversions(), 1);
});
test('PDF passa intacto', async () => {
  const s = setup();
  assert.equal(await s.service.toPdfBytes(doc('application/pdf'), PDF), PDF);
  assert.equal(s.conversions(), 0);
});
test('material comum promovido duas vezes cai no mesmo objeto', async () => {
  const s = setup();
  const first = await s.service.promoteToOriginal(doc('application/pdf'), PDF, 'prof');
  const second = await s.service.promoteToOriginal(doc('application/pdf'), PDF, 'prof');
  assert.deepEqual(first, second); assert.equal(s.objects.size, 1); assert.match(first.objectKey, /^originals\/prof\/doc-1\/[a-f0-9]{64}\.pdf$/);
});
test('slide no bucket de originais vira PDF, com cópia de leitura e referência nova', async () => {
  const s = setup(); s.objects.set('originals/prof/doc-1/x.pptx', Buffer.from('PK'));
  const result = await s.service.convertOriginal(doc('x'), { objectKey: 'originals/prof/doc-1/x.pptx', generation: 1n, sha256: null }, 'prof');
  assert.match(result!.objectKey, /\.pdf$/); assert.equal(s.references[0]!.converted, true); assert.ok(s.reading.has('prof/doc-1-aula'));
});
test('PDF protegido do bucket de originais é aberto; o já pronto não é tocado', async () => {
  const s = setup(); s.objects.set('originals/a.pdf', PDF);
  assert.ok((await s.service.convertOriginal(doc('application/pdf'), { objectKey: 'originals/a.pdf', generation: 1n, sha256: null }, 'prof'))!.sha256);
  assert.equal(await s.service.convertOriginal(doc('application/pdf'), { objectKey: 'originals/a.pdf', generation: 1n, sha256: 'a'.repeat(64) }, 'prof'), null);
});
test('senha, arquivo ruim e conversor travado são definitivos, com frase para o professor; queda externa é tentada de novo', async () => {
  const failing = (code: 'DOCUMENT_CONVERSION_PASSWORD' | 'DOCUMENT_CONVERSION_INVALID_FILE' | 'DOCUMENT_CONVERSION_TIMEOUT') => setup({ convert: async () => { throw new DocumentConversionError(code); } }).service.toPdfBytes(doc(DOCX), Buffer.from('PK'));
  await assert.rejects(failing('DOCUMENT_CONVERSION_PASSWORD'), (error) => error instanceof PermanentTaskError && /senha/.test(error.message));
  await assert.rejects(failing('DOCUMENT_CONVERSION_INVALID_FILE'), PermanentTaskError);
  await assert.rejects(failing('DOCUMENT_CONVERSION_TIMEOUT'), (error) => error instanceof PermanentTaskError && PERMANENT_MESSAGES.some((re) => re.test(error.message)));
  await assert.rejects(setup({ convert: async () => { throw new Error('interrompido por SIGKILL'); } }).service.toPdfBytes(doc(DOCX), Buffer.from('PK')), (error) => !(error instanceof PermanentTaskError));
});
test('se outra tentativa gravou antes, vale o PDF guardado (mesmo hash)', async () => {
  const s = setup(); let first = true;
  const service = setup({ readingStore: { async download() { if (first) { first = false; return null; } return PDF; }, async upload() { return false; } }, convert: async () => Buffer.from('%PDF-outra versao') }).service;
  assert.deepEqual(Buffer.from(await service.toPdfBytes(doc(DOCX), Buffer.from('PK'))), PDF); void s;
});
test('só objeto inexistente conta como "ainda não convertido"', () => {
  assert.equal(isMissingObject({ message: 'Object not found' }), true);
  assert.equal(isMissingObject({ originalError: { status: 400 } }), true);
  assert.equal(isMissingObject({ message: 'fetch failed' }), false);
  assert.equal(isMissingObject({ statusCode: '503' }), false);
});
