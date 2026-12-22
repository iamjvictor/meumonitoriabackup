import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleKnowledgeChunks, assembleKnowledgeChunksWithDiagnostics } from '../knowledge-document.assembler.js';

const page = (pageNumber: number, batchKey: string, elements: Array<{ externalIndex: number; type: string; text: string; level?: number | null }>) => ({
  page: { pageNumber, elements: elements.map((element) => ({ ...element, bbox: null, level: element.level ?? null })) },
  batchKey,
});

test('assembles complete paragraphs in order across a batch boundary at pages 10–11', () => {
  const chunks = assembleKnowledgeChunks([
    page(10, 'batch-1-10', [
      { externalIndex: 0, level: 0, type: 'TITLE', text: 'Capítulo 2' },
      { externalIndex: 1, type: 'TEXT', text: 'O parágrafo termina por completo na página 10.' },
    ]),
    page(11, 'batch-11-20', [
      { externalIndex: 0, type: 'TEXT', text: 'Este é outro parágrafo completo na página 11.' },
    ]),
  ]);

  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0]?.pages, [10, 11]);
  assert.deepEqual(chunks[0]?.headings, ['Capítulo 2']);
  assert.ok(chunks[0]?.content.includes('página 10.\nEste é outro parágrafo'));
});

test('joins a sentence that crosses the pages 10–11 batch boundary into the same chunk and records the seam', () => {
  const { chunks, seams } = assembleKnowledgeChunksWithDiagnostics([
    page(10, 'batch-1-10', [
      { externalIndex: 0, level: 0, type: 'TITLE', text: 'Capítulo 2' },
      { externalIndex: 1, type: 'TEXT', text: 'O parágrafo fica interrompido na página 10 e' },
    ]),
    page(11, 'batch-11-20', [
      { externalIndex: 0, type: 'TEXT', text: 'continua na página 11 sem identificador estável.' },
    ]),
  ]);
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0]?.pages, [10, 11]);
  assert.ok(chunks[0]?.content.includes('página 10 e\ncontinua na página 11'));
  assert.deepEqual(seams, [{ pageBefore: 10, pageAfter: 11, kind: 'TEXT', leftType: 'TEXT', rightType: 'TEXT' }]);
});

test('keeps the table header as context when a table continues across the batch boundary', () => {
  const { chunks, seams } = assembleKnowledgeChunksWithDiagnostics([
    page(10, 'batch-1-10', [
      { externalIndex: 0, type: 'TABLE', text: '| Item | Valor |\n| A | 10 |' },
    ]),
    page(11, 'batch-11-20', [
      { externalIndex: 0, type: 'TABLE', text: '| B | 11 |' },
    ]),
  ]);
  assert.equal(seams[0]?.kind, 'TABLE');
  const content = chunks.map((chunk) => chunk.content).join('\n');
  assert.ok(content.includes('| Item | Valor |\n| B | 11 |'), 'continuação recebe o cabeçalho');
});

test('a heading that starts the next batch is not a seam and keeps chapter order', () => {
  const { chunks, seams } = assembleKnowledgeChunksWithDiagnostics([
    page(10, 'batch-1-10', [{ externalIndex: 0, type: 'TEXT', text: 'Fim do capítulo 1 sem ponto final' }]),
    page(11, 'batch-11-20', [
      { externalIndex: 0, level: 0, type: 'TITLE', text: 'Capítulo 2' },
      { externalIndex: 1, type: 'TEXT', text: 'Início do capítulo 2.' },
    ]),
  ]);
  assert.deepEqual(seams, []);
  const content = chunks.map((chunk) => chunk.content).join('\n');
  assert.ok(content.indexOf('Fim do capítulo 1') < content.indexOf('Capítulo 2'));
});

test('a seam never splits the joined parts when the chunk is full', () => {
  const filler = Array.from({ length: 60 }, (_, index) => `Frase completa número ${index} sobre o tema.`).join(' ');
  const chunks = assembleKnowledgeChunks([
    page(10, 'batch-1-10', [
      { externalIndex: 0, type: 'TEXT', text: filler },
      { externalIndex: 1, type: 'TEXT', text: 'A frase quebrada começa aqui e' },
    ]),
    page(11, 'batch-11-20', [{ externalIndex: 0, type: 'TEXT', text: 'termina na página seguinte.' }]),
  ]);
  const joined = chunks.find((chunk) => chunk.content.includes('termina na página seguinte.'));
  assert.ok(joined?.content.includes('começa aqui e\ntermina'), 'as duas partes ficam no mesmo chunk');
});
