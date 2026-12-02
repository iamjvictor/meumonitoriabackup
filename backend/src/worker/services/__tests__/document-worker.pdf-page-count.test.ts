import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { getPdfPageCount } from '../document-worker.service.js';

test('PDF.js page counting preserves the caller PDF buffer for the parser upload', async () => {
  const pdfBytes = Uint8Array.from(makeOnePagePdf());
  const before = Uint8Array.from(pdfBytes);
  const hashBefore = createHash('sha256').update(pdfBytes).digest('hex');

  assert.equal(await getPdfPageCount(pdfBytes), 1);
  assert.equal(pdfBytes.length, before.length);
  assert.equal(createHash('sha256').update(pdfBytes).digest('hex'), hashBefore);
  assert.deepEqual(pdfBytes, before);
});

function makeOnePagePdf() {
  const parts = ['%PDF-1.4\n'];
  const offsets = [0];
  for (const object of [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n',
  ]) {
    offsets.push(Buffer.byteLength(parts.join('')));
    parts.push(object);
  }
  const xrefOffset = Buffer.byteLength(parts.join(''));
  parts.push(`xref\n0 5\n0000000000 65535 f \n${offsets.slice(1).map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.from(parts.join(''));
}
