import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { cleanupUnconfirmedOriginals } from '../incomplete-uploads-cleanup.service.js';
import { inspectPdf } from '../pdf-inspection.js';
import { ReadingCopyService, type ReadingCopyDocument } from '../reading-copy.service.js';
import { compressPdfFile } from '../../../../services/pdf-compression.service.js';
import { FakeOriginalStorage, syntheticPdf } from './fakes.js';

const HOUR = 3_600_000; const TTL = 24 * HOUR; const NOW = new Date('2026-12-22T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

test('limpeza: apaga só objeto sem documento e mais velho que ticket + 24 h; simulação por padrão', async () => {
  const storage = new FakeOriginalStorage();
  storage.put('originals/t/a/1.pdf', syntheticPdf(), 'application/pdf', ago(3 * TTL)); // órfão antigo
  storage.put('originals/t/b/2.pdf', syntheticPdf(), 'application/pdf', ago(3 * TTL)); // tem documento
  storage.put('originals/t/c/3.pdf', syntheticPdf(), 'application/pdf', ago(TTL + HOUR)); // ainda dentro da carência (ticket pode estar vivo)
  storage.put('originals/t/d/4.pdf', syntheticPdf(), 'application/pdf', ago(5 * HOUR)); // recente
  const references = { async findReferenced(_bucket: string, keys: string[]) { return new Set(keys.filter((k) => k === 'originals/t/b/2.pdf')); } };
  const dry = await cleanupUnconfirmedOriginals({ storage, references, ticketTtlMs: TTL, now: () => NOW });
  assert.deepEqual({ ...dry }, { scanned: 4, referenced: 1, tooRecent: 2, orphaned: 1, deleted: 0, failed: 0, dryRun: true, orphanBytes: storage.objects.get('originals/t/a/1.pdf')!.content.length });
  assert.equal(storage.objects.size, 4);
  const real = await cleanupUnconfirmedOriginals({ storage, references, ticketTtlMs: TTL, now: () => NOW, dryRun: false });
  assert.equal(real.deleted, 1); assert.deepEqual([...storage.objects.keys()].sort(), ['originals/t/b/2.pdf', 'originals/t/c/3.pdf', 'originals/t/d/4.pdf']);
  const again = await cleanupUnconfirmedOriginals({ storage, references, ticketTtlMs: TTL, now: () => NOW, dryRun: false });
  assert.equal(again.deleted, 0, 'idempotente');
});

test('limpeza: respeita o máximo por execução, ignora data ausente e recusa carência menor que a validade do ticket', async () => {
  const storage = new FakeOriginalStorage();
  for (let i = 0; i < 5; i++) storage.put(`originals/t/x/${i}.pdf`, syntheticPdf(), 'application/pdf', ago(10 * TTL));
  const references = { async findReferenced() { return new Set<string>(); } };
  const limited = await cleanupUnconfirmedOriginals({ storage, references, ticketTtlMs: TTL, now: () => NOW, dryRun: false, maxDeletes: 2 });
  assert.equal(limited.deleted, 2); assert.equal(storage.objects.size, 3);
  storage.objects.get('originals/t/x/2.pdf')!.createdAt = null as never;
  const noDate = await cleanupUnconfirmedOriginals({ storage, references, ticketTtlMs: TTL, now: () => NOW, dryRun: false });
  assert.ok(storage.objects.has('originals/t/x/2.pdf')); assert.equal(noDate.tooRecent, 1);
  await assert.rejects(cleanupUnconfirmedOriginals({ storage, references, ticketTtlMs: TTL, graceMs: TTL - 1 }), /CLEANUP_GRACE_MUST_EXCEED_TICKET_TTL/);
});

test('inspeção em streaming: memória não cresce com o tamanho (300 MB sintéticos lidos em blocos de 1 MiB)', async () => {
  const total = 300 * 1024 * 1024; const block = Buffer.alloc(1024 * 1024, 0x20);
  const head = Buffer.from('%PDF-1.7\n'); const tailPart = Buffer.from('\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
  const size = head.length + total + tailPart.length;
  async function* generate() { yield head; for (let i = 0; i < 300; i++) yield block; yield tailPart; }
  const rangeOf = (start: number, end: number) => {
    const out = Buffer.alloc(end - start + 1, 0x20);
    head.copy(out, 0, 0, Math.max(0, Math.min(head.length - start, out.length)));
    const tailStart = size - tailPart.length; if (end >= tailStart) tailPart.copy(out, Math.max(0, tailStart - start), Math.max(0, start - tailStart));
    return out;
  };
  global.gc?.(); const before = process.memoryUsage().rss; let peak = before;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  const result = await inspectPdf({ readRange: async (s, e) => rangeOf(s, e), stream: () => Readable.from(generate()) }, size);
  clearInterval(timer); peak = Math.max(peak, process.memoryUsage().rss);
  assert.equal(result.ok, true);
  assert.ok(peak - before < 100 * 1024 * 1024, `RSS cresceu ${((peak - before) / 1048576).toFixed(0)} MiB para ler 300 MiB`);
});

test('inspeção: /Encrypt dividido entre dois blocos é encontrado; texto comum e PDF válido passam', async () => {
  const content = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100, 0x20), Buffer.from('trailer << /Enc'), Buffer.from('rypt 5 0 R >>\n%%EOF\n')]);
  const source = (buffer: Buffer) => ({ readRange: async (s: number, e: number) => buffer.subarray(s, e + 1), stream: () => Readable.from([buffer.subarray(0, 9 + 100 + 15), buffer.subarray(9 + 100 + 15)]) });
  const inspected = await inspectPdf(source(content), content.length);
  assert.equal(inspected.ok && inspected.encrypted, true);
  const plain = syntheticPdf('/Title (relatorio de criptografia)\n');
  const open = await inspectPdf(source(plain), plain.length);
  assert.equal(open.ok && !open.encrypted, true);
  assert.deepEqual(await inspectPdf(source(Buffer.from('tiny')), 4), { ok: false, reason: 'NOT_PDF' });
});

function readingFixture(over: { size?: number; compress?: (i: { inputPath: string; outputPath: string; targetBytes: number }) => Promise<any>; existing?: boolean } = {}) {
  const storage = new FakeOriginalStorage();
  const content = syntheticPdf('', over.size ?? 2000);
  const generation = storage.put('originals/t/d/o.pdf', content);
  const uploads: Array<{ path: string; bytes: number }> = []; const events: string[] = []; const dirs: string[] = [];
  const document: ReadingCopyDocument = { id: 'd', storagePath: 't/m/s/whole-subject/d-livro.pdf', original: { bucket: storage.bucket, objectKey: 'originals/t/d/o.pdf', generation, sizeBytes: content.length } };
  const base = tmpdir();
  const service = new ReadingCopyService({
    storage, tempDir: base, targetBytes: 1000, onEvent: (e) => events.push(e),
    findDocument: async (id) => (id === 'd' ? document : id === 'plain' ? { ...document, original: null } : null),
    store: { async exists() { return Boolean(over.existing); }, async upload(path, bytes) { uploads.push({ path, bytes: bytes.length }); } },
    compress: over.compress ?? (async ({ outputPath }) => { await writeFile(outputPath, Buffer.from('%PDF-1.4 comprimido')); return { ok: true, profile: 'ebook', finalSizeBytes: 19 }; }),
  });
  return { service, uploads, events, storage, base, dirs };
}
const leftovers = async (base: string) => (await readdir(base)).filter((n) => n.startsWith('mmia-reading-copy-'));

test('cópia de leitura: baixa o original por geração, comprime, sobe no caminho de leitura e limpa o temporário', async () => {
  const before = await leftovers(tmpdir());
  const f = readingFixture();
  assert.equal(await f.service.createForDocument('d'), 'created');
  assert.deepEqual(f.uploads, [{ path: 't/m/s/whole-subject/d-livro.pdf', bytes: 19 }]);
  assert.deepEqual(await leftovers(tmpdir()), before);
});

test('cópia de leitura: idempotente (já existe), sem original (documento comum) e documento inexistente', async () => {
  assert.equal(await readingFixture({ existing: true }).service.createForDocument('d'), 'already_exists');
  const f = readingFixture();
  assert.equal(await f.service.createForDocument('plain'), 'not_applicable'); assert.equal(await f.service.createForDocument('nope'), 'not_applicable');
  assert.equal(f.uploads.length, 0);
});

test('cópia de leitura: se a compressão não fica abaixo do alvo, não grava nada e o original continua a fonte (original_only)', async () => {
  const f = readingFixture({ compress: async () => ({ ok: false }) });
  assert.equal(await f.service.createForDocument('d'), 'original_only');
  assert.equal(f.uploads.length, 0); assert.ok(f.events.includes('document.reading_copy_not_small_enough'));
});

test('cópia de leitura: falha de compressão libera o temporário e propaga o erro para a fila repetir', async () => {
  const before = await leftovers(tmpdir());
  const f = readingFixture({ compress: async () => { throw new Error('gs caiu'); } });
  await assert.rejects(f.service.createForDocument('d'), /gs caiu/);
  assert.deepEqual(await leftovers(tmpdir()), before);
});

test('cópia de leitura: original já menor que o alvo é copiado sem recomprimir', async () => {
  const f = readingFixture({ size: 10, compress: async () => { throw new Error('não deveria comprimir'); } });
  (f.service as any).deps.targetBytes = 10_000;
  assert.equal(await f.service.createForDocument('d'), 'created');
});

test('compressPdfFile: usa o primeiro perfil que cabe no alvo, descarta saída inválida e não altera a entrada', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cmp-test-')); const input = join(dir, 'in.pdf'); const output = join(dir, 'out.pdf');
  await writeFile(input, syntheticPdf('', 500));
  try {
    const profiles: string[] = [];
    const result = await compressPdfFile({ inputPath: input, outputPath: output, targetBytes: 300, run: async (args) => {
      profiles.push(args.find((a) => a.startsWith('-dPDFSETTINGS'))!);
      await writeFile(output, profiles.length === 1 ? Buffer.alloc(900, 0x41) : Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(100)]));
    } });
    assert.deepEqual(profiles, ['-dPDFSETTINGS=/ebook', '-dPDFSETTINGS=/screen']);
    assert.deepEqual(result, { ok: true, profile: 'screen', finalSizeBytes: 108 });
    const none = await compressPdfFile({ inputPath: input, outputPath: output, targetBytes: 10, run: async () => { await writeFile(output, Buffer.alloc(500)); } });
    assert.deepEqual(none, { ok: false });
    await access(input);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
