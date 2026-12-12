import assert from 'node:assert/strict';
import test from 'node:test';
import type { MilitaryItem, PedagogicalAssessment } from './contracts.js';
import { programSchema } from './coverage.js';
import { bindingSchema, buildBankCounts, buildDocumentaryCoverage, indexDocumentaryEvidence } from './documentary.js';
import { simulate } from './simulation.js';

const id = '00000000-0000-4000-8000-000000000001';
const otherId = '00000000-0000-4000-8000-000000000002';
const original = { subject: 'Física', topic: null, subtopic: null };
const officialPath = { subject: 'Física', topic: 'Mecânica', subtopic: null };
const program = programSchema.parse({
  scope: {
    group: 'Grupo sintético', institution: 'Escola', board: 'Banca', contest: 'Concurso',
    modality: 'EAGS', specialty: 'Eletrônica', phase: 'Prova escrita',
    applicationYear: 2020, admissionYear: 2021, edition: 'Edição 2021', paper: 'Caderno A',
  },
  path: officialPath, discipline: 'Ciências',
  url: 'https://example.org/edital.pdf', locator: 'Anexo A, item 2.1',
  primarySourceVerified: true, exactEditionAndModality: true, completeScopeVerified: true, amendmentsChecked: true,
});
const binding = bindingSchema.parse({
  id, contentHash: 'hash-original', scope: program.scope, path: program.path,
  programUrl: program.url, programLocator: program.locator,
  questionEvidence: { url: 'https://example.org/prova.pdf', locator: 'Caderno A, questão 1', verified: true },
});
const inventory = new Map([[id, 'hash-original'], [otherId, 'mesmo programa, outra questão']]);
const item: MilitaryItem = {
  id, statement: 'Enunciado sintético', alternatives: ['A', 'B'], current: original,
  rawOrigin: { board: 'Banca importada' }, manualFields: [], incomplete: false, figureDependent: false, linkedCopies: 0,
};
const assessment: PedagogicalAssessment = {
  candidates: { topic: { value: 'Mecânica', confidence: 'high', rule: 'teste', evidence: ['tarefa'] } },
};

test('edital exatamente vinculado aceita caminho e mantém banca, escola e concurso separados', () => {
  const resolve = indexDocumentaryEvidence([program], [binding], inventory);
  const decision = resolve(id, officialPath);
  assert.equal(decision.status, 'confirmed');
  assert.equal(resolve(otherId, officialPath).status, 'pending');
  const result = simulate(item, null, ['UNRESOLVED_ORIGIN'], assessment, null, [], decision);
  assert.equal(result.decision, 'propor');
  assert.deepEqual(result.after, officialPath);
  assert.equal(result.origin, null);
  assert.equal(result.documentary.program?.scope.board, 'Banca');
  assert.equal(result.documentary.program?.scope.institution, 'Escola');
  assert.equal(result.documentary.program?.scope.contest, 'Concurso');
  const counts = buildBankCounts([result], [{
    id, origin: null, raw: { board: 'Banca importada', institution: 'Outra escola', exam_name: 'Registro bruto', exam_year: 2020 },
  }]);
  assert.equal(counts.importedWithInferredContest[0]?.board, 'Banca importada');
  assert.equal(counts.importedWithInferredContest[0]?.contest, null);
  assert.equal(counts.documented[0]?.board, 'Banca');
  assert.equal(counts.documented[0]?.contest, 'Concurso');
  const manual = simulate({ ...item, manualFields: null }, null, [], assessment, null, [], decision);
  assert.equal(manual.decision, 'revisar');
  assert.deepEqual(manual.after, original);
});

test('banca, programa de outro escopo e referência indireta não comprovam caminho por si', () => {
  for (const mismatch of [
    { scope: { ...program.scope, edition: 'Outra edição' } },
    { scope: { ...program.scope, modality: 'CFS' } },
    { scope: { ...program.scope, specialty: 'Outra especialidade' } },
    { scope: { ...program.scope, specialty: null } },
    { scope: { ...program.scope, phase: 'Outra fase' } },
    { locator: 'Outro item' },
    { primarySourceVerified: false },
    { exactEditionAndModality: false },
    { amendmentsChecked: false },
  ]) {
    const resolve = indexDocumentaryEvidence([{ ...program, ...mismatch }], [binding], inventory);
    assert.deepEqual(resolve(id, officialPath), { status: 'pending', reason: 'NO_EXACT_VERIFIED_PROGRAM' });
  }
  const wrongHash = indexDocumentaryEvidence([program], [{ ...binding, contentHash: 'antigo' }], inventory);
  assert.deepEqual(wrongHash(id, officialPath), { status: 'pending', reason: 'STALE_ITEM_BINDING' });
  const conflict = indexDocumentaryEvidence([program], [binding, binding], inventory);
  assert.deepEqual(conflict(id, officialPath), { status: 'pending', reason: 'CONFLICTING_ITEM_BINDINGS' });
  const unverified = indexDocumentaryEvidence([program], [{ ...binding, questionEvidence: { ...binding.questionEvidence, verified: false } }], inventory);
  assert.deepEqual(unverified(id, officialPath), { status: 'pending', reason: 'UNVERIFIED_QUESTION_EVIDENCE' });
});

test('separa sugestão pedagógica extra da cobertura documental', () => {
  const resolve = indexDocumentaryEvidence([program], [binding], inventory);
  const extra = { ...officialPath, subtopic: 'Cinemática' };
  const decision = resolve(id, extra);
  assert.equal(decision.status, 'pending');
  const result = simulate(item, null, [], {
    ...assessment,
    candidates: { ...assessment.candidates, subtopic: { value: 'Cinemática', confidence: 'high', evidence: ['tarefa'], rule: 'teste' } },
  }, null, [], decision);
  assert.deepEqual(result.candidate, extra);
  assert.deepEqual(result.after, original);
  assert.ok(result.blockers.includes('UNVERIFIED_OFFICIAL_PROGRAM'));
  assert.equal(result.documentary.program?.path.subtopic, null);
  const coverage = buildDocumentaryCoverage([result], [program]);
  assert.equal(coverage.paths[0]?.after.band, null);
  assert.equal(coverage.paths[0]?.after.status, 'incompleto');
  const confirmed = simulate(item, null, [], assessment, null, [], resolve(id, officialPath));
  assert.equal(buildDocumentaryCoverage([confirmed], [program]).paths.find(({ path }) => path.topic === 'Mecânica')?.after.count, 1);
});

test('EAGS com pontuação também exige especialidade', async () => {
  const { isVerifiedProgram } = await import('./documentary.js');
  const { programSchema } = await import('./coverage.js');
  const base = {
    scope: { group: 'Aeronáutica', institution: 'EEAR', board: 'EEAR', contest: 'E.A.G.S.', modality: 'E.A.G.S.',
      edition: '2023', applicationYear: 2022, admissionYear: 2023, specialty: null, phase: null, paper: 'Prova 1' },
    path: { subject: 'Matemática', topic: 'Funções', subtopic: null }, discipline: 'Matemática',
    url: 'https://example.org/edital.pdf', locator: 'Anexo E', primarySourceVerified: true,
    exactEditionAndModality: true, completeScopeVerified: true, amendmentsChecked: true,
  };
  for (const modality of ['E.A.G.S.', 'e-a-g-s', 'EAGS', 'EAGS/CFS', 'Pré-EAGS']) {
    const program = programSchema.parse({ ...base, scope: { ...base.scope, modality } });
    assert.equal(isVerifiedProgram(program), false, modality);
    assert.equal(isVerifiedProgram({ ...program, scope: { ...program.scope, specialty: 'Controle de Tráfego Aéreo' } }), true, modality);
  }
  assert.equal(isVerifiedProgram(programSchema.parse({ ...base, scope: { ...base.scope, modality: 'CFS' } })), true);
});
