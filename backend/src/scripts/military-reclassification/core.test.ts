import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildCoverage, programSchema } from './coverage.js';
import { type DocumentaryDecision } from './documentary.js';
import { loadExtraction } from './input.js';
import { assessOrigin } from './origin.js';
import { readSemicolon, reconcileTriage } from './semicolon.js';
import { simulate } from './simulation.js';
import type { MilitaryItem, PedagogicalAssessment, Scope } from './contracts.js';

const item: MilitaryItem = {
  id: '00000000-0000-4000-8000-000000000001', statement: 'Texto sintético', alternatives: ['A', 'B'],
  rawOrigin: {}, current: { subject: 'Matemática', topic: 'Funções', subtopic: null },
  manualFields: [], linkedCopies: 0, incomplete: false, figureDependent: false,
};
const source = { institution: 'Escola Naval', board: 'Organizadora', exam_name: 'Organizadora - Aspirante da Escola Naval - Prova 1 - 2020', exam_year: 2020 };
const { origin } = assessOrigin(source);
const assessment: PedagogicalAssessment = {
  candidates: { subtopic: { value: 'Função afim', confidence: 'high', rule: 'teste', evidence: ['Relação de primeiro grau'] } },
  secondary: [{ value: { subject: 'Matemática', topic: 'Álgebra', subtopic: null }, confidence: 'medium', rule: 'secundária', evidence: ['Há uma equação'] }],
};

const confirmed: DocumentaryDecision = {
  status: 'confirmed',
  program: programSchema.parse({
    scope: origin?.value, path: { subject: 'Matemática', topic: 'Funções', subtopic: 'Função afim' },
    discipline: 'Matemática', url: 'https://example.org/edital.pdf', locator: 'Anexo A, item 1',
    primarySourceVerified: true, exactEditionAndModality: true, completeScopeVerified: true, amendmentsChecked: true,
  }),
  questionEvidence: { url: 'https://example.org/prova.pdf', locator: 'Questão 1', verified: true },
};

test('separa instituição, banca, concurso e anos e não usa a banca como instituição', () => {
  assert.equal(origin?.value.institution, 'Escola Naval');
  assert.equal(origin?.value.contest, 'CPAEN');
  assert.equal(origin?.value.board, 'Organizadora');
  assert.equal(origin?.value.phase, 'Prova 1');
  assert.equal(origin?.value.applicationYear, null);
  assert.equal(origin?.value.admissionYear, null);
  assert.equal(assessOrigin({ ...source, institution: 'Academia da Força Aérea' }).blockers[0], 'CONFLICTING_EVIDENCE');
  assert.equal(assessOrigin({ institution: null, board: 'CIAGA', exam_name: 'CIAGA - Marinha - Oficial da Marinha Mercante - 2020', exam_year: 2020 }).origin, null);
  const eags = assessOrigin({ ...source, institution: null, exam_name: 'Org - EEAR - EAGS - Especialidade: Eletrônica - 2020' });
  assert.equal(eags.origin?.value.modality, 'EAGS');
  assert.equal(eags.origin?.value.specialty, 'Eletrônica');
});

test('só propõe alteração segura; origem e níveis têm confiança própria', () => {
  const record = simulate(item, origin, [], assessment, null, [], confirmed);
  assert.equal(record.decision, 'propor');
  assert.equal(record.after.subtopic, 'Função afim');
  assert.equal(record.confidence.origin, 'medium');
  assert.equal(record.confidence.subtopic, 'high');
  assert.equal(record.secondary[0]?.confidence, 'medium');
  assert.equal(simulate({ ...item, current: record.after }, origin, [], assessment, null, [], confirmed).decision, 'manter');
  for (const variant of [
    { manualFields: null }, { manualFields: ['subtopic'] as const }, { linkedCopies: 1 },
    { linkedCopies: null }, { incomplete: true }, { figureDependent: true },
  ]) {
    const modified = { ...item, ...variant };
    const r = simulate({ ...modified, manualFields: modified.manualFields && [...modified.manualFields] }, origin, [], assessment, null);
    assert.equal(r.decision, 'revisar');
    assert.deepEqual(r.before, r.after);
    assert.equal(r.candidate.subtopic, 'Função afim');
  }
});

test('abstém em caso de conflito, evidência fraca ou hierarquia legada incompatível', () => {
  const differentSubject: PedagogicalAssessment = {
    candidates: { subject: { value: 'Física', confidence: 'high', rule: 'teste', evidence: ['evidência'] } },
  };
  assert.deepEqual(simulate(item, origin, [], differentSubject, null).blockers, ['INCOMPATIBLE_HIERARCHY', 'UNVERIFIED_OFFICIAL_PROGRAM']);
  const weak: PedagogicalAssessment = {
    candidates: { subtopic: { value: 'Função afim', confidence: 'medium', rule: 'teste', evidence: ['evidência'] } },
  };
  assert.deepEqual(simulate(item, origin, [], weak, null, [], confirmed).blockers, ['INSUFFICIENT_EVIDENCE']);
  assert.deepEqual(simulate(item, origin, [], { ...assessment, blockers: ['CONFLICTING_EVIDENCE'] }, null).after, item.current);
});

test('cobertura deduplica só nos totais, separa secundárias e só admite zero documentado', () => {
  assert.ok(origin);
  const record = simulate(item, origin, [], assessment, 'duplicata', [], confirmed);
  const program = programSchema.parse({
    scope: origin.value, path: { subject: 'Física', topic: 'Mecânica', subtopic: null },
    discipline: 'Ciências', url: 'https://example.org/edital.pdf', locator: 'Anexo X',
    primarySourceVerified: true, exactEditionAndModality: true, completeScopeVerified: true, amendmentsChecked: true,
  });
  const coverage = buildCoverage([{ ...record, before: record.after }, { ...record, before: record.after, id: 'cópia' }], [program]);
  const root = coverage.paths.find(({ path }) => path.subject === 'Matemática' && !path.topic);
  assert.equal(root?.after.count, 1);
  assert.equal(coverage.paths.some(({ path }) => path.topic === 'Álgebra'), false);
  assert.equal(coverage.paths.find(({ path }) => path.topic === 'Mecânica')?.after.status, 'ausente');
  const reference = buildCoverage([], [{ ...program, exactEditionAndModality: false }]);
  assert.equal(reference.paths[0]?.before.status, 'incompleto');
  const missing = { ...item, current: { subject: null, topic: null, subtopic: null } };
  const unknown = simulate(missing, null, [], { candidates: {} }, null);
  const uncertain = buildCoverage([unknown], [program]);
  assert.equal(uncertain.paths[0]?.after.band, null);
  assert.equal(uncertain.unclassified[0]?.status, 'nao_classificado');
  const other: Scope = { ...origin.value, paper: 'Outra prova', edition: '2021' };
  assert.equal(buildCoverage([record], [{ ...program, scope: other }]).paths.find(({ scope }) => scope?.edition === '2021')?.after.band, '0');
});

test('reconcilia arquivo por hash, universo, ID e vínculos', () => {
  const row = {
    id: item.id, exam_type: 'MILITAR', exam_name: 'Prova', exam_year: 2020, institution: null, board: null,
    subject: 'Matemática', topic: null, subtopic: null, subsubtopic: null, statement_text: 'Sintético',
    alternatives: [{ label: 'A', text: 'A' }, { label: 'B', text: 'B' }],
    content_hash: 'hash-teste', status: 'IMPORTED', image_count: 0, copies_in_monitors: 0, vinculos: [],
  };
  const jsonl = Buffer.from(JSON.stringify(row) + '\n');
  const ids = JSON.stringify({ id: row.id, copias: 0, category_origins: [] });
  const manifest = JSON.stringify({
    universo_banco: { militar: 1 }, extraidos: 1, ids_unicos: 1, copias_monitores: 0,
    sha256_itens: createHash('sha256').update(jsonl).digest('hex'),
  });
  assert.equal(loadExtraction(jsonl, ids, manifest).entries[0]?.item.manualFields, null);
  assert.throws(() => loadExtraction(jsonl, ids + '\n' + ids, manifest), /ID repetido/);
  assert.throws(() => loadExtraction(jsonl, ids.replace(row.id, '00000000-0000-4000-8000-000000000002'), manifest), /divergentes/);
  assert.throws(() => loadExtraction(Buffer.concat([jsonl, Buffer.from('\n')]), ids, manifest), /SHA-256/);
});

test('lê CSV com BOM, CRLF, aspas, ponto e vírgula e quebras no campo', () => {
  assert.deepEqual(readSemicolon('\uFEFFa;b\r\n"c;""d""\ne";1\r\n'), [['a', 'b'], ['c;"d"\ne', '1']]);
  assert.throws(() => readSemicolon('a;b\n"x;y'), /aspas em aberto/);
  assert.deepEqual(reconcileTriage('nº de questões;grupo\n3;A', 2), { groups: 1, count: 3, difference: -1 });
});
