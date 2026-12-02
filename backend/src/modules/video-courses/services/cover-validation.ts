import sharp, { type Metadata } from 'sharp';

const formatForMimeType: Record<string, string> = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };

export async function validateCourseCover(bytes: Buffer, contentType: string): Promise<void> {
  let metadata: Metadata;
  try { metadata = await sharp(bytes, { limitInputPixels: 25_000_000 }).metadata(); }
  catch { throw new Error('INVALID_COVER_FILE'); }
  const expectedFormat = formatForMimeType[contentType.toLowerCase()];
  if (!expectedFormat || metadata.format !== expectedFormat || !metadata.width || !metadata.height) throw new Error('INVALID_COVER_FILE');
  const ratio = metadata.width / metadata.height;
  if (Math.abs(ratio - (16 / 9)) > 0.04) throw new Error('COVER_ASPECT_RATIO_INVALID');
}
