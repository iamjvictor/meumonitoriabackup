import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';

export type PdfInspection =
  /** `encrypted`: quem processa remove a proteção antes (o PDF pode só ter restrição de cópia e abrir sem senha). */
  | { ok: true; sha256: string; encrypted: boolean }
  | { ok: false; reason: 'NOT_PDF' | 'TRUNCATED' };

const HEAD_BYTES = 1024;
const TAIL_BYTES = 4096;
// Dicionário de criptografia referenciado no trailer: "/Encrypt 12 0 R" ou "/Encrypt <<".
const ENCRYPT_TOKEN = Buffer.from('/Encrypt');
const ENCRYPT_VALUE = /^\s*(?:<<|\d+\s+\d+\s+R)/;
const LOOKAHEAD = 48;
const CARRY = LOOKAHEAD + ENCRYPT_TOKEN.length;

/** Procura direto nos bytes (sem converter o bloco inteiro em texto), para não gerar lixo de memória em arquivos grandes. */
export function hasEncryptDictionary(buffer: Buffer) {
  let from = 0;
  for (;;) {
    const at = buffer.indexOf(ENCRYPT_TOKEN, from);
    if (at < 0) return false;
    const after = buffer.subarray(at + ENCRYPT_TOKEN.length, at + ENCRYPT_TOKEN.length + LOOKAHEAD).toString('latin1');
    if (ENCRYPT_VALUE.test(after)) return true;
    from = at + 1;
  }
}

export interface PdfInspectionSource {
  readRange(start: number, endInclusive: number): Promise<Buffer>;
  stream(): Readable;
}

/**
 * Confere o PDF real sem carregá-lo na memória: assinatura %PDF- no início, %%EOF no fim (arquivo não truncado)
 * e, numa única leitura em streaming, o SHA-256 e a presença do dicionário /Encrypt (PDF com senha).
 * A memória usada é constante (um bloco do stream + 64 bytes de sobra entre blocos).
 */
export async function inspectPdf(source: PdfInspectionSource, sizeBytes: number): Promise<PdfInspection> {
  if (sizeBytes < 16) return { ok: false, reason: 'NOT_PDF' };
  const head = await source.readRange(0, Math.min(HEAD_BYTES, sizeBytes) - 1);
  if (head.subarray(0, 5).toString('latin1') !== '%PDF-') return { ok: false, reason: 'NOT_PDF' };
  const tail = await source.readRange(Math.max(0, sizeBytes - TAIL_BYTES), sizeBytes - 1);
  if (!tail.toString('latin1').includes('%%EOF')) return { ok: false, reason: 'TRUNCATED' };

  const hash = createHash('sha256');
  let carry: Buffer = Buffer.alloc(0);
  let encrypted = false;
  let total = 0;
  for await (const chunk of source.stream()) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    hash.update(buffer);
    if (!encrypted) {
      // Emenda entre blocos: os últimos bytes do bloco anterior + o começo deste.
      if (carry.length > 0 && hasEncryptDictionary(Buffer.concat([carry, buffer.subarray(0, LOOKAHEAD)]))) encrypted = true;
      else if (hasEncryptDictionary(buffer)) encrypted = true;
      carry = Buffer.from(buffer.subarray(Math.max(0, buffer.length - CARRY)));
    }
  }
  if (total !== sizeBytes) return { ok: false, reason: 'TRUNCATED' };
  return { ok: true, sha256: hash.digest('hex'), encrypted };
}
