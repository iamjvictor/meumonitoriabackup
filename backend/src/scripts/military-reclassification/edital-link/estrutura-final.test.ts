import assert from 'node:assert/strict';
import { test } from 'node:test';
import { amostra, amostraV2, caminho, estrutura, markdown, problemas, resumo, type Linha } from './estrutura-final.js';

const L = (id: string, over: Partial<Linha> = {}): Linha => ({ id, escola: 'EEAR', edicao: 'E1', materia: 'Física', topico: 'Ondas', subtopico: 'Som',
  estado_materia: 'canonica', estado_topico: 'aceito', estado_subtopico: 'aceito', decisao: 'aceito', ...over });

test('estrutura final: caminho por estado, soma = total, aceitas × em revisão e resumo por escola', () => {
  assert.deepEqual(caminho(L('a')), ['Física', 'Ondas', 'Som']);
  assert.deepEqual(caminho(L('b', { estado_subtopico: 'pendente' })), ['Física', 'Ondas', '(subtópico pendente)'], 'sugestão pendente não entra no nó');
  assert.deepEqual(caminho(L('c', { estado_subtopico: 'nao_se_aplica', subtopico: '' })), ['Física', 'Ondas', '(tópico sem subtópicos)']);
  assert.deepEqual(caminho(L('d', { topico: '', subtopico: '' })), ['Física', '(tópico pendente)', '']);
  assert.deepEqual(caminho(L('e', { materia: '', estado_materia: 'duplicata' })), ['(duplicata de outra questão)', '', '']);
  const rows = [L('a'), L('b', { estado_subtopico: 'sugerido', decisao: 'revisao_humana' }), L('c', { estado_subtopico: 'pendente', decisao: 'imagem' }),
    L('d', { materia: '', estado_materia: 'sem_materia', decisao: 'sem_edital', estado_subtopico: 'pendente' }), L('e', { escola: 'ESA', decisao: 'idioma_misto', estado_subtopico: 'pendente' })];
  const { md, escolas, total } = markdown(rows);
  assert.equal(total, rows.length);
  const fis = escolas.get('EEAR')!.filhos.get('Física')!;
  assert.deepEqual([fis.total, fis.aceitas, fis.filhos.get('Ondas')!.filhos.get('Som')!.total], [3, 1, 2]);
  assert.match(md, /\| EEAR \| 4 \| 1 \| 0 \| 1 \| 1 \| 0 \| 1 \| 1 \| 25% \| 100% \|/);
  assert.equal(resumo(rows).get('ESA')!.idioma_misto, 1);
  assert.deepEqual(problemas(escolas), []);
  assert.equal(estrutura([L('x'), L('y', { escola: 'ESA' })]).size, 2);
});

test('estrutura final: aceito_proxy separado de aceito (coluna própria, não conta como aceita)', () => {
  const rows = [L('a'), L('p', { escola: 'IME', decisao: 'aceito_proxy', estado_subtopico: 'pendente' }), L('q', { escola: 'IME', decisao: 'sem_edital', estado_subtopico: 'pendente' })];
  const { md, escolas, total } = markdown(rows);
  assert.equal(total, 3);
  assert.equal(escolas.get('IME')!.aceitas, 0);
  assert.deepEqual([resumo(rows).get('IME')!.aceito, resumo(rows).get('IME')!.aceito_proxy], [0, 1]);
  assert.match(md, /\| IME \| 2 \| 0 \| 1 \| 0 \| 0 \| 0 \| 1 \|/);
  assert.match(md, /\| \*\*Total\*\* \| 3 \| 1 \| 1 \|/);
});

test('estrutura final: nome duplicado entre irmãos e artefato são problemas', () => {
  const dup = estrutura([L('a'), L('b', { topico: 'ONDAS' })]);
  assert.match(problemas(dup)[0]!, /nome duplicado/);
  assert.match(problemas(estrutura([L('a', { subtopico: 'Termo- dinâmica' })]))[0]!, /hifenização/);
});

test('amostra cega: só subtópicos aceitos, estratificada, ≥ 1 por escola, determinística e sem repetir id', () => {
  const rows = [...Array.from({ length: 80 }, (_, i) => L(`e${i}`)), ...Array.from({ length: 15 }, (_, i) => L(`s${i}`, { escola: 'ESA' })),
    L('c1', { escola: 'CFN' }), ...Array.from({ length: 30 }, (_, i) => L(`p${i}`, { escola: 'CFN', estado_subtopico: 'pendente' }))];
  const a = amostra(rows, 20, 'x');
  assert.equal(a.length, 20);
  assert.equal(new Set(a.map((r) => r.id)).size, 20);
  assert.ok(a.every((r) => r.estado_subtopico === 'aceito'));
  const by = a.reduce((m, r) => ({ ...m, [r.escola]: (m[r.escola] ?? 0) + 1 }), {} as Record<string, number>);
  assert.deepEqual(by, { CFN: 1, EEAR: 16, ESA: 3 });
  assert.deepEqual(amostra(rows, 20, 'x').map((r) => r.id), a.map((r) => r.id));
  assert.equal(amostra(rows.slice(0, 3), 50, 'x').length, 3, 'pool menor que n');
});

test('amostra v2: N fora da EEAR + M da EEAR; tira a amostra anterior só se sobrar o bastante', () => {
  const rows = [...Array.from({ length: 30 }, (_, i) => L(`e${i}`)), ...Array.from({ length: 8 }, (_, i) => L(`c${i}`, { escola: 'CIAGA' })),
    ...Array.from({ length: 4 }, (_, i) => L(`n${i}`, { escola: 'CN' }))];
  const { sample } = amostraV2(rows, 60, 20, 'x', new Set(['c0', 'e0']));
  assert.equal(sample.filter((r) => r.escola !== 'EEAR').length, 12, 'menos de 60 fora da EEAR: usa todos, inclusive os já medidos');
  const eear = sample.filter((r) => r.escola === 'EEAR');
  assert.equal(eear.length, 20);
  assert.ok(!eear.some((r) => r.id === 'e0'), 'EEAR com sobra: tira o já medido');
  assert.equal(new Set(sample.map((r) => r.id)).size, sample.length);
});
