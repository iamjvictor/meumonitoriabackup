import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { loadAndAssembleCheckpoints } from '../knowledge-generation-materializer.service.js';

const documentId = '7af3c4ad-75a4-4dac-8327-becf514b8da4';
const runId = '91b04432-2e8b-47b6-8acb-e72d52097359';
const batchKey = 'a'.repeat(64);
const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
type Reading = { text: string; reviewReason?: string; status?: string; externalIndex?: number; imagePath?: string | null };

function assemble(formulas: Reading[], options: { stage?: string | null; omitReadings?: boolean; extraFile?: string; omitImages?: boolean } = {}) {
  const id = (index: number) => `formulas/f-${String(index).repeat(32)}.png`;
  const elements = [
    { externalIndex: 0, level: null, type: 'TEXT', text: 'Antes.', bbox: null },
    ...formulas.map(({ text }, index) => ({ externalIndex: index + 1, level: null, type: 'FORMULA', text, bbox: null })),
  ];
  const files = [
    { path: 'document.json', bytes: Buffer.from(JSON.stringify({ schema_name: 'DoclingDocument', texts: [] })) },
    { path: 'document.md', bytes: Buffer.from('# Livro') },
    ...(options.omitImages ? [] : formulas.map((_, index) => ({ path: id(index), bytes: Buffer.from(`png-${index}`) }))),
    ...(options.extraFile ? [{ path: options.extraFile, bytes: Buffer.from('x') }] : []),
    { path: 'layout.json', bytes: Buffer.from(JSON.stringify({ schemaVersion: 'docling-layout-v1', pages: [{ pageNumber: 1, elements }] })) },
  ].map(({ path, bytes }) => ({ path, sha256: sha(bytes), contentBase64: bytes.toString('base64') }));
  const artifact = Buffer.from(JSON.stringify(files));
  const manifest = {
    schemaVersion: 'knowledge-batch-v1', documentId, runId, contentHash: 'b'.repeat(64), configurationHash: 'c'.repeat(64),
    parserVersion: '2.122.0', pageStart: 1, pageEnd: 1, status: 'COMPLETED', visualAssets: [],
    pages: [{ pageNumber: 1, status: 'CONVERTED', characterCount: elements.reduce((sum, { text }) => sum + Array.from(text).length, 0), layoutItemCount: elements.length, imageCount: 0, errors: [] }],
    files: files.map(({ path, sha256 }) => ({ path, sha256 })),
    ...(options.omitReadings ? {} : { formulaReadings: { schemaVersion: 'formula-readings-v1', items: formulas.map((formula, index) => ({
      pageNumber: 1, externalIndex: formula.externalIndex ?? index + 1, status: formula.status ?? 'READ',
      reviewReason: formula.reviewReason ?? null, imagePath: formula.imagePath === undefined ? id(index) : formula.imagePath,
    })) } }),
  };
  return loadAndAssembleCheckpoints({
    batches: [{ id: 'b', pageStart: 1, pageEnd: 1, batchKey, status: 'COMPLETED', artifactPath: 'private/c.json', artifactChecksum: sha(artifact), manifest }],
    documentId, runId, pageCount: 1, contentHash: 'b'.repeat(64), configurationHash: 'c'.repeat(64), parserVersion: '2.122.0',
    runFormulaStage: options.stage === undefined ? 'openrouter-v1' : options.stage,
    storage: { async upload() { return { error: null }; }, async download() { return { data: new Blob([artifact]), error: null }; } },
  });
}

test('só fórmula incerta ou que não abre no KaTeX vira pendência', async () => {
  const result = await assemble([
    { text: '\\Delta S = \\frac{q_{\\mathrm{rev}}}{T} \\tag{3}' },
    { text: 'x_1', reviewReason: 'DIVERGENT' },
    { text: '\\frac{a}{\\naoexiste}' },
    { text: 'a = b \\\\ = c' },
  ]);
  assert.deepEqual([...result.ocrReviewFlags].map(([key, { code, externalIndex }]) => [key, code, externalIndex]), [
    [`${batchKey}:1:2`, 'FORMULA_READING_UNCERTAIN', 2],
    [`${batchKey}:1:3`, 'FORMULA_NOT_RENDERABLE', 3],
  ]);
  assert.equal(result.ocrReviewFlags.get(`${batchKey}:1:2`)!.textSha256, sha(Buffer.from('x_1')));
});

test('fórmula sem leitura continua bloqueando a publicação', async () => {
  await assert.rejects(assemble([{ text: '', status: 'UNREAD' }]), /FORMULA/u);
});

test('registro das leituras precisa bater com o perfil, o layout e as imagens', async () => {
  const ok = [{ text: 'x' }];
  await assert.rejects(assemble(ok, { omitReadings: true }), /não correspondem ao perfil/u);
  await assert.rejects(assemble(ok, { stage: null }), /não correspondem ao perfil/u);
  await assert.rejects(assemble([{ text: 'x', externalIndex: 0 }]), /não corresponde ao layout/u);
  await assert.rejects(assemble([{ text: '', status: 'READ' }]), /não corresponde ao layout/u);
  await assert.rejects(assemble(ok, { omitImages: true }), /sem a imagem original/u);
  await assert.rejects(assemble([{ text: 'x', imagePath: null }]), /sem a imagem original/u);
  await assert.rejects(assemble(ok, { extraFile: `formulas/f-${'9'.repeat(32)}.png` }), /sem leitura correspondente/u);
  await assert.rejects(assemble(ok, { extraFile: 'formulas/outra.png' }), /não permitido/u);
});

test('sem a opção ligada o pacote antigo segue igual', async () => {
  const result = await assemble([{ text: 'x' }], { stage: null, omitReadings: true, omitImages: true });
  assert.equal(result.ocrReviewFlags.size, 0);
});
