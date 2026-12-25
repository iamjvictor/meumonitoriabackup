import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assembleKnowledgeChunksWithDiagnostics, findBatchBoundarySeams, type KnowledgeLayoutPage } from '../knowledge-document.assembler.js';

type Pages = Array<{ batchKey: string; page: KnowledgeLayoutPage }>;
/** Saída real do parser nas páginas 9 a 12 do livro sintético de 310 páginas (10 e 11 escaneadas). */
const real = (): Pages => JSON.parse(readFileSync(new URL('./fixtures/knowledge-seam-pages-9-12.json', import.meta.url), 'utf8'));

type Part = { type: string; text: string; bbox?: number[] };
const boundary = (left: Part[], right: Part[]): Pages => [[10, 'a', left], [11, 'b', right]].map(([pageNumber, batchKey, parts]) => ({
  batchKey: batchKey as string,
  page: { pageNumber: pageNumber as number, elements: (parts as Part[]).map((part, externalIndex) => ({ level: null, bbox: null, ...part, externalIndex })) },
}));
const kinds = (left: Part[], right: Part[]) => findBatchBoundarySeams(boundary(left, right)).map(({ kind }) => kind);
const count = (text: string, part: string) => text.split(part).length - 1;

const TABLE = '|Grandeza | Valor | Unidade | |item 0|158|u0| |item 1|724|u1|';
const CONTINUATION = '|item 6|42|u6| |item7|43|u7|';

test('emenda real 10→11: frase e tabela sem cabeçalho continuam na página seguinte', () => {
  const { chunks, seams } = assembleKnowledgeChunksWithDiagnostics(real());
  assert.deepEqual(seams, [
    { pageBefore: 10, pageAfter: 11, kind: 'TEXT', leftType: 'TEXT', rightType: 'TEXT' },
    { pageBefore: 10, pageAfter: 11, kind: 'TABLE', leftType: 'TEXT', rightType: 'CODE' },
  ]);
  const sentence = chunks.find(({ content }) => content.includes('continua na\npøgina seguinte sem perder'));
  assert.ok(sentence, 'as duas metades da frase ficam juntas');
  const table = chunks.find(({ content }) => content.includes('|item 6|42|u6|'))!;
  assert.match(table.content, /\| Grandeza \| Valor \| Unidade \|\n\|item 6\|42\|u6\|/u, 'a continuação recebe o cabeçalho da tabela');
});

test('emenda real 10→11: nada some, nada duplica e a proveniência cobre todos os itens', () => {
  const pages = real();
  const { chunks } = assembleKnowledgeChunksWithDiagnostics(pages);
  const content = chunks.map((chunk) => chunk.content).join('\n');
  const words = (text: string) => text.split(/\s+/u).filter(Boolean).length;
  const source = pages.flatMap(({ page }) => page.elements.map((element) => element.text ?? ''));
  // A única adição é a linha de cabeçalho repetida na continuação da tabela.
  assert.equal(words(content), words(source.join(' ')) + words('| Grandeza | Valor | Unidade |'));
  for (const title of ['Captulo 1 - Seo 10', 'Ccaptulo 1 - Seo 11']) assert.equal(count(content, title), 1, title);
  const provenance = new Set(chunks.flatMap((chunk) => chunk.provenance.map((item) => `${item.page}:${item.externalIndex}`)));
  assert.equal(provenance.size, source.length);
});

test('emenda real 11→12 e páginas do mesmo lote não geram emenda', () => {
  const [nine, ten, eleven, twelve] = real();
  assert.deepEqual(findBatchBoundarySeams([{ ...eleven!, batchKey: 'x' }, { ...twelve!, batchKey: 'y' }]), []);
  assert.deepEqual(findBatchBoundarySeams([{ ...nine!, batchKey: 'x' }, { ...ten!, batchKey: 'y' }]), []);
  assert.deepEqual(findBatchBoundarySeams([ten!, eleven!].map((entry) => ({ ...entry, batchKey: 'x' }))), []);
});

test('título de seção de verdade no início do lote separa: não é pulado nem emendado', () => {
  const open = { type: 'TEXT', text: 'A frase fica aberta e' };
  assert.deepEqual(kinds([open], [{ type: 'SECTION_HEADER', text: 'Fotossíntese' }, { type: 'TEXT', text: 'continua o assunto.' }]), []);
  // Mesmo com posição na página, sem repetição em outra página não há prova de cabeçalho corrido.
  assert.deepEqual(kinds([{ ...open, bbox: [55, 193, 334, 181] }], [
    { type: 'SECTION_HEADER', text: 'Fotossíntese', bbox: [55, 787, 213, 772] }, { type: 'TEXT', text: 'continua o assunto.', bbox: [55, 749, 322, 739] },
  ]), []);
});

test('título novo na mesma posição do cabeçalho corrido não é confundido com ele', () => {
  const pages = real();
  pages[2]!.page.elements[0]!.text = 'Exercícios de revisão';
  assert.deepEqual(findBatchBoundarySeams(pages), []);
});

test('rodapé com número de página não esconde a frase que atravessa a fronteira', () => {
  const footer = (number: string) => ({ type: 'TEXT', text: number, bbox: [290, 40, 305, 30] });
  const pages = boundary(
    [{ type: 'TEXT', text: 'Parágrafo inteiro.', bbox: [55, 700, 400, 600] }, { type: 'TEXT', text: 'A frase começa aqui e', bbox: [55, 200, 334, 180] }, footer('10')],
    [{ type: 'TEXT', text: 'termina na outra página.', bbox: [55, 750, 334, 740] }, footer('11')],
  );
  assert.deepEqual(findBatchBoundarySeams(pages).map(({ kind }) => kind), ['TEXT']);
  const content = assembleKnowledgeChunksWithDiagnostics(pages).chunks.map((chunk) => chunk.content).join('\n');
  assert.ok(content.includes('começa aqui e\ntermina na outra'));
  assert.equal(count(content, '\n10\n'), 1, 'o número da página continua no texto');
});

test('tabela lida como TEXT ou CODE: só a estrutura igual dos dois lados vira emenda', () => {
  assert.deepEqual(kinds([{ type: 'TEXT', text: TABLE }], [{ type: 'CODE', text: CONTINUATION }]), ['TABLE']);
  const cases: Record<string, [Part, Part]> = {
    'código com barras': [{ type: 'TEXT', text: TABLE }, { type: 'CODE', text: 'if (a | b | c) { return x || y; }' }],
    'colunas diferentes': [{ type: 'TEXT', text: TABLE }, { type: 'CODE', text: '|item 6|42| |item7|43|' }],
    'tabela nova com cabeçalho próprio': [{ type: 'TEXT', text: TABLE }, { type: 'TEXT', text: '|Planeta | Massa | Raio | |Marte|6|33|' }],
    'tabela nova com legenda': [{ type: 'TEXT', text: TABLE }, { type: 'TEXT', text: `Tabela 11 ${CONTINUATION}` }],
    'uma linha solta': [{ type: 'TEXT', text: TABLE }, { type: 'CODE', text: '|x|y|z|' }],
    'texto comum depois da tabela': [{ type: 'TEXT', text: TABLE }, { type: 'TEXT', text: 'Novo parágrafo completo.' }],
  };
  for (const [name, [left, right]] of Object.entries(cases)) assert.ok(!kinds([left], [right]).includes('TABLE'), name);
});

test('cabeçalho repetido pelo próprio livro na continuação não é duplicado', () => {
  const { chunks, seams } = assembleKnowledgeChunksWithDiagnostics(boundary(
    [{ type: 'TABLE', text: '| Item | Valor |\n| A | 10 |' }], [{ type: 'TABLE', text: '| Item | Valor |\n| B | 11 |' }],
  ));
  assert.deepEqual(seams.map(({ kind }) => kind), ['TABLE']);
  assert.equal(count(chunks.map((chunk) => chunk.content).join('\n'), '| Item | Valor |'), 2);
});
