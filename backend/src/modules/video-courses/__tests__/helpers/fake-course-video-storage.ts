import { createReadStream, createWriteStream } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CourseVideoStorage } from '../../storage/course-video-gcs.storage.js';

export class FakeCourseVideoStorage implements CourseVideoStorage {
  readonly objects = new Map<string, { data: Buffer; contentType: string }>();

  async createResumableUpload(key: string, contentType: string) { this.objects.set(key, { data: Buffer.alloc(0), contentType }); return `fake://upload/${encodeURIComponent(key)}`; }
  async getMetadata(key: string) {
    const object = this.objects.get(key); if (!object) throw new Error('FAKE_GCS_NOT_FOUND');
    return { sizeBytes: object.data.length, contentType: object.contentType, etag: `fake-${object.data.length}` };
  }
  async delete(key: string) { this.objects.delete(key); }
  readStream(key: string) { const object = this.objects.get(key); if (!object) throw new Error('FAKE_GCS_NOT_FOUND'); return Readable.from([object.data]); }
  async downloadToFile(key: string, destination: string) { const object = this.objects.get(key); if (!object) throw new Error('FAKE_GCS_NOT_FOUND'); await pipeline(Readable.from([object.data]), createWriteStream(destination, { flags: 'wx', mode: 0o600 })); }
  async uploadFromFile(key: string, sourcePath: string, contentType: string) { await pipeline(createReadStream(sourcePath), new WritableBuffer((data) => this.objects.set(key, { data, contentType }))); }
  async uploadBuffer(key: string, data: Buffer, contentType: string) { this.objects.set(key, { data: Buffer.from(data), contentType }); }
  async createSignedReadUrl(key: string, expiresAt: Date) { return `https://storage.googleapis.com/fake-bucket/${key}?X-Goog-Signature=fake&expires=${expiresAt.getTime()}`; }
  seed(key: string, data: Buffer, contentType = 'video/mp4') { this.objects.set(key, { data: Buffer.from(data), contentType }); }
}

class WritableBuffer extends Writable {
  private chunks: Buffer[] = [];
  constructor(private readonly save: (data: Buffer) => void) { super(); }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) { this.chunks.push(Buffer.from(chunk)); callback(); }
  override _final(callback: (error?: Error | null) => void) { this.save(Buffer.concat(this.chunks)); callback(); }
}
