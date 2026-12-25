import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DocumentOriginalStorage, OriginalObjectMetadata } from '../original-storage.js';

type Stored = { generation: string; content: Buffer; contentType: string; createdAt: Date; metadata: Record<string, string> };

/** GCS em memória: só para testes de serviço. O adaptador real é coberto contra o emulador (gcs-adapter.test.ts). */
export class FakeOriginalStorage implements DocumentOriginalStorage {
  readonly bucket = 'originais-teste';
  objects = new Map<string, Stored>();
  sessions: Array<{ key: string; contentType: string; origin?: string }> = [];
  deleted: string[] = [];
  private counter = 1;
  put(key: string, content: Buffer, contentType = 'application/pdf', createdAt = new Date('2026-12-20T00:00:00Z')) {
    const generation = String(1_700_000_000_000_000 + this.counter++);
    this.objects.set(key, { generation, content, contentType, createdAt, metadata: {} });
    return generation;
  }
  async createResumableSession(key: string, contentType: string, origin?: string) { this.sessions.push({ key, contentType, origin }); return `https://storage.example.test/upload/session/${this.sessions.length}`; }
  private meta(key: string, o: Stored): OriginalObjectMetadata { return { bucket: this.bucket, key, generation: o.generation, sizeBytes: o.content.length, contentType: o.contentType, crc32c: 'AAAAAA==', createdAt: o.createdAt, customMetadata: o.metadata }; }
  async getMetadata(key: string) { const o = this.objects.get(key); return o ? this.meta(key, o) : null; }
  async readRange(key: string, generation: string, start: number, end: number) { const o = this.get(key, generation); return o.content.subarray(start, end + 1); }
  readStream(key: string, generation: string) { const o = this.get(key, generation); return Readable.from([o.content.subarray(0, Math.ceil(o.content.length / 2)), o.content.subarray(Math.ceil(o.content.length / 2))]); }
  private get(key: string, generation: string) { const o = this.objects.get(key); if (!o || o.generation !== generation) throw Object.assign(new Error('not found'), { code: 404 }); return o; }
  async deleteGeneration(key: string, generation: string) { const o = this.objects.get(key); if (o && o.generation === generation) { this.objects.delete(key); this.deleted.push(key); } }
  async deleteKeys(keys: string[]) { for (const key of keys) this.objects.delete(key); }
  async patchMetadata(key: string, generation: string, metadata: Record<string, string>) { Object.assign(this.get(key, generation).metadata, metadata); }
  async *list(prefix: string) { for (const [key, o] of [...this.objects]) if (key.startsWith(prefix)) yield { key, generation: o.generation, sizeBytes: o.content.length, createdAt: o.createdAt }; }
  async downloadToFile(key: string, generation: string, destination: string) { await pipeline(Readable.from([this.get(key, generation).content]), createWriteStream(destination, { flags: 'wx' })); }
  async uploadFromFile() { throw new Error('não usado'); }
}

export const sha256 = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
/** PDF sintético mínimo e válido na forma (assinatura, corpo, %%EOF), sem conteúdo real. */
export function syntheticPdf(extra = '', padBytes = 0) {
  return Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${extra}`), Buffer.alloc(padBytes, 0x20), Buffer.from('\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n')]);
}
