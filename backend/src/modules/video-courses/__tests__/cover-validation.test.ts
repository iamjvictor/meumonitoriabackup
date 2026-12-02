import assert from 'node:assert/strict';
import sharp from 'sharp';
import test from 'node:test';
import { validateCourseCover } from '../services/cover-validation.js';

test('accepts a decodable 16:9 image with a matching MIME type', async () => {
  const image = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
  await assert.doesNotReject(validateCourseCover(image, 'image/jpeg'));
});

test('rejects a valid image with the wrong aspect ratio or a spoofed content type', async () => {
  const image = await sharp({ create: { width: 900, height: 900, channels: 3, background: '#ffffff' } }).png().toBuffer();
  await assert.rejects(() => validateCourseCover(image, 'image/png'), /COVER_ASPECT_RATIO_INVALID/);
  await assert.rejects(() => validateCourseCover(image, 'image/jpeg'), /INVALID_COVER_FILE/);
});
