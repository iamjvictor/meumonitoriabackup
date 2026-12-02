export const COURSE_MATERIAL_MAX_BYTES = 50 * 1024 * 1024;

export type CourseMaterialKind = 'IMAGE' | 'SLIDES' | 'PDF';

type MaterialFormat = { kind: CourseMaterialKind; mimeType: string };

const formats: Record<string, MaterialFormat> = {
  '.png': { kind: 'IMAGE', mimeType: 'image/png' },
  '.jpg': { kind: 'IMAGE', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'IMAGE', mimeType: 'image/jpeg' },
  '.webp': { kind: 'IMAGE', mimeType: 'image/webp' },
  '.ppt': { kind: 'SLIDES', mimeType: 'application/vnd.ms-powerpoint' },
  '.pptx': { kind: 'SLIDES', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  '.odp': { kind: 'SLIDES', mimeType: 'application/vnd.oasis.opendocument.presentation' },
  '.pdf': { kind: 'PDF', mimeType: 'application/pdf' },
};

export function validateCourseMaterial(
  fileName: string,
  contentType: string,
  contents: Buffer,
): MaterialFormat | null {
  const extension = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();
  const format = formats[extension];
  if (!format || contentType.split(';', 1)[0]?.trim().toLowerCase() !== format.mimeType) return null;

  const startsWith = (signature: number[]) => contents.length >= signature.length && signature.every((byte, index) => contents[index] === byte);
  let signatureValid = false;
  switch (extension) {
    case '.png': signatureValid = startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); break;
    case '.jpg':
    case '.jpeg': signatureValid = startsWith([0xff, 0xd8, 0xff]); break;
    case '.webp': signatureValid = startsWith([0x52, 0x49, 0x46, 0x46]) && contents.subarray(8, 12).toString('ascii') === 'WEBP'; break;
    case '.ppt': signatureValid = startsWith([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); break;
    case '.pptx': signatureValid = startsWith([0x50, 0x4b, 0x03, 0x04]) && contents.includes(Buffer.from('ppt/presentation.xml')); break;
    case '.odp': signatureValid = startsWith([0x50, 0x4b, 0x03, 0x04]) && contents.includes(Buffer.from('application/vnd.oasis.opendocument.presentation')); break;
    case '.pdf': signatureValid = contents.subarray(0, 5).toString('ascii') === '%PDF-'; break;
  }
  return signatureValid && contents.length > 0 && contents.length <= COURSE_MATERIAL_MAX_BYTES ? format : null;
}

export function sanitizeCourseMaterialFileName(fileName: string): string {
  return fileName.replace(/[\x00-\x1f\x7f/\\]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 180) || 'material';
}

export function courseMaterialContentDisposition(fileName: string): string {
  const safeName = sanitizeCourseMaterialFileName(fileName).replace(/"/g, '_');
  const encodedName = encodeURIComponent(safeName).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`;
}
