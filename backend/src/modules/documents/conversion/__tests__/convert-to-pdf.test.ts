import assert from 'node:assert/strict';
import { link, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { convertToPdf, DocumentConversionError, openProduced, runIsolated, toUtf8Text } from '../convert-to-pdf.js';
import { formatForKey, formatForMime, hasPlausibleSignature } from '../document-formats.js';

const docx = formatForKey('a/b.docx')!;
const zip = Buffer.concat([Buffer.from('PK\u0003\u0004', 'latin1'), Buffer.alloc(40)]);

test('foto vira PDF de uma página, válido e com a imagem dentro', async () => {
  const photo = await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#fff' } }).jpeg().toBuffer();
  const pdf = (await convertToPdf({ bytes: photo, format: formatForMime('image/jpeg')! })).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-')); assert.match(pdf, /%%EOF\s*$/); assert.match(pdf, /\/DCTDecode/); assert.match(pdf, /\/Count 1\b/);
});
test('imagem corrompida é erro definitivo, não falha do servidor', async () => {
  const broken = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(100)]);
  await assert.rejects(convertToPdf({ bytes: broken, format: formatForMime('image/png')! }), (error) => error instanceof DocumentConversionError && error.code === 'DOCUMENT_CONVERSION_INVALID_FILE');
});
test('conteúdo que não é o declarado é recusado antes de chamar o conversor', async () => {
  await assert.rejects(convertToPdf({ bytes: Buffer.from('<html>'), format: docx, run: async () => assert.fail('não deveria converter') }), /INVALID_FILE/);
});
test('Word com senha é reconhecido', async () => {
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.alloc(600), Buffer.from('EncryptedPackage', 'utf16le')]);
  await assert.rejects(convertToPdf({ bytes: ole, format: docx }), (error) => error instanceof DocumentConversionError && error.code === 'DOCUMENT_CONVERSION_PASSWORD');
});
test('o conversor não recebe segredo do servidor', async () => {
  let seen: Record<string, string> = {};
  const pdf = await convertToPdf({ bytes: zip, format: docx, env: { PATH: '/usr/bin', DATABASE_URL: 'segredo', OPENROUTER_API_KEY: 'segredo' }, run: async (_binary, args, options) => {
    seen = options.env;
    await writeFile(join(args[args.indexOf('--outdir') + 1]!, 'source.pdf'), '%PDF-1.7\n%%EOF');
  } });
  assert.ok(pdf.toString().startsWith('%PDF-'));
  assert.ok(!Object.values(seen).includes('segredo'));
});
test('prazo derruba o conversor travado', async () => {
  await assert.rejects(runIsolated('/bin/sh', ['-c', 'sleep 20'], { cwd: '/', env: {}, timeoutMs: 100 }), /TIMEOUT/);
});
test('texto do Bloco de Notas antigo mantém os acentos', () => {
  assert.match(toUtf8Text(Buffer.from('Reação química', 'latin1')).toString('utf8'), /Reação química/);
  assert.match(toUtf8Text(Buffer.from('Reação química', 'utf8')).toString('utf8'), /Reação química/);
});
test('assinaturas', () => {
  assert.equal(hasPlausibleSignature(docx, zip), true);
  assert.equal(hasPlausibleSignature(formatForMime('application/pdf')!, zip), false);
  assert.equal(formatForMime('application/x-msdownload'), null);
});
test('TXT salvo como Unicode (UTF-16) é aceito', () => {
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Ligação iônica', 'utf16le')]);
  assert.equal(hasPlausibleSignature(formatForMime('text/plain')!, utf16), true);
  assert.match(toUtf8Text(utf16).toString('utf8'), /Ligação iônica/);
});

test('morte por memória ou programa ausente é passageira; quebra do conversor é do arquivo', async () => {
  const run = (script: string) => runIsolated('/bin/sh', ['-c', script], { cwd: '/', env: {}, timeoutMs: 5_000 }).then(() => null, (error: unknown) => error);
  for (const script of ['exit 137', 'exit 143', 'exit 127', 'exit 126', 'kill -9 $$']) assert.equal(await run(script) instanceof DocumentConversionError, false, script);
  for (const script of ['exit 1', 'exit 134', 'exit 139']) assert.equal(await run(script) instanceof DocumentConversionError, true, script);
});
test('saída do conversor que aponta para outro arquivo é recusada', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'saida-'));
  try {
    await writeFile(join(directory, 'outro.pdf'), '%PDF-segredo');
    await symlink(join(directory, 'outro.pdf'), join(directory, 'atalho.pdf'));
    await assert.rejects(openProduced(join(directory, 'atalho.pdf')), /DOCUMENT_CONVERSION_FAILED/);
    await (await openProduced(join(directory, 'outro.pdf'))).close();
    await link(join(directory, 'outro.pdf'), join(directory, 'duro.pdf'));
    await assert.rejects(openProduced(join(directory, 'duro.pdf')), /DOCUMENT_CONVERSION_FAILED/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('conversor que troca a pasta de saída por atalho não lê PDF de outra pasta', async () => {
  const other = await mkdtemp(join(tmpdir(), 'outro-professor-'));
  try {
    await writeFile(join(other, 'original.pdf'), '%PDF-de-outro-professor');
    await assert.rejects(convertToPdf({ bytes: zip, format: docx, run: async (_binary, args, { cwd }) => {
      const output = args[args.indexOf('--outdir') + 1]!;
      await rename(output, join(cwd, 'velha')); await symlink(other, output);
    } }), /DOCUMENT_CONVERSION_FAILED/);
  } finally { await rm(other, { recursive: true, force: true }); }
});
