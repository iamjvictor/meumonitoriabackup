import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COURSE_MATERIAL_MAX_BYTES,
  courseMaterialContentDisposition,
  sanitizeCourseMaterialFileName,
  validateCourseMaterial,
} from '../services/course-material-validation.js';

test('accepts only a recognized extension, matching MIME, and matching file signature', () => {
  const pdf = Buffer.from('%PDF-1.4\nconteúdo');
  const pptx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('ppt/presentation.xml')]);
  const odp = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('application/vnd.oasis.opendocument.presentation')]);
  assert.equal(validateCourseMaterial('aula.pdf', 'application/pdf', pdf)?.kind, 'PDF');
  assert.equal(validateCourseMaterial('slides.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', pptx)?.kind, 'SLIDES');
  assert.equal(validateCourseMaterial('slides.odp', 'application/vnd.oasis.opendocument.presentation', odp)?.kind, 'SLIDES');
  assert.equal(validateCourseMaterial('fake.pdf', 'application/pdf', Buffer.from('not a PDF')), null);
  assert.equal(validateCourseMaterial('apostila.pdf', 'image/png', pdf), null);
  assert.equal(validateCourseMaterial('malware.exe', 'application/pdf', pdf), null);
});

test('rejects files above the 50 MiB limit', () => {
  const oversized = Buffer.alloc(COURSE_MATERIAL_MAX_BYTES + 1);
  oversized.write('%PDF-1.4');
  assert.equal(validateCourseMaterial('apostila.pdf', 'application/pdf', oversized), null);
});

test('sanitizes path and control characters in downloaded filenames', () => {
  const safeName = sanitizeCourseMaterialFileName('../apostila\r\n"final".pdf');
  const disposition = courseMaterialContentDisposition('../apostila\r\n"final".pdf');
  assert.equal(safeName.includes('\r'), false);
  assert.equal(safeName.includes('/'), false);
  assert.equal(disposition.includes('\r'), false);
  assert.equal(disposition.includes('\n'), false);
  assert.match(disposition, /attachment/);
  assert.match(courseMaterialContentDisposition("professor's slides.pdf"), /professor%27s%20slides\.pdf/);
});
