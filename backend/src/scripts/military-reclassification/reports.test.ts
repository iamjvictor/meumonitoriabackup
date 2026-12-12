import assert from 'node:assert/strict';
import test from 'node:test';
import type { MilitaryItem, PedagogicalAssessment } from './contracts.js';
import { assessOrigin } from './origin.js';
import { reconcileBooklets, reconcileOrigins } from './origin-report.js';
import { simulate } from './simulation.js';
import { buildSuggestionReport } from './suggestions.js';

const officer = 'EPCAR - Aeronáutica - Aspirante a Oficial - 2020';
const school = 'Escola Preparatória de Cadetes do Ar';
const id = '00000000-0000-4000-8000-000000000001';
const raw = { institution: 'Ministério da Defesa - Aeronáutica', board: school, exam_name: officer, exam_year: 2020 };

test('concilia oficiais sem atribuir instituição a partir da banca e sem alterar o registro AFA', () => {
  const byInstitution = { ...raw, institution: school, exam_name: 'EPCAR - EPCAR - Oficial Aviador - 2020' };
  const afa = { ...raw, institution: 'Academia da Força Aérea' };
  assert.equal(assessOrigin(raw).reason, 'EPCAR_OFFICER_ORGANIZER');
  assert.equal(assessOrigin(byInstitution).reason, 'EPCAR_OFFICER_INSTITUTION');
  assert.equal(assessOrigin(afa).origin?.value.group, 'AFA');
  const header = 'instituição;sigla atual;nº de questões;anos;observação;triagem por título, sem confirmação';
  const csv = [header, ...[raw, byInstitution].map((row) =>
    `${row.institution};EPCAR;1;2020;Prova: ${row.exam_name} | banca: ${row.board};Oficiais`)
  ].join('\n');
  const report = reconcileOrigins(csv, [raw, byInstitution, afa].map((row, index) => ({
    id: String(index), raw: row, ...assessOrigin(row),
  })));
  assert.equal(report.summary.noOrigin, 2);
  assert.equal(report.summary.epcarOfficers.exportCount, 2);
  assert.equal(report.summary.epcarOfficers.differingGroups, 0);
});

test('confere o confronto documental por ID sem atribuir edição do caderno a outros itens', () => {
  const match = { id, ano: 2020, docs: ['caderno-a', 'caderno-b'] };
  const entry = { id, raw, ...assessOrigin(raw) };
  assert.deepEqual(reconcileBooklets([match], [entry]), {
    ids: 1, matchedBookletsByRecordedYear: { '2020 / caderno-a': 1, '2020 / caderno-b': 1 },
    multipleBooklets: 1, automaticScopeBindings: 0,
  });
  assert.throws(() => reconcileBooklets([{ ...match, ano: 2021 }], [entry]), /divergente/);
  assert.throws(() => reconcileBooklets([match, match], [entry]), /duplicado/);
});

test('separa sugestões por campo e preserva valores efetivos com histórico desconhecido', () => {
  const item: MilitaryItem = {
    id, current: { subject: 'Matemática', topic: null, subtopic: null },
    statement: 'Sintético', alternatives: ['A', 'B'], rawOrigin: {}, manualFields: null,
    incomplete: false, figureDependent: false, linkedCopies: 0,
  };
  const { origin, blockers } = assessOrigin({ ...raw, institution: 'Academia da Força Aérea' });
  const base = simulate(item, origin, blockers, { candidates: {} }, null);
  const assessment: PedagogicalAssessment = {
    candidates: { topic: { value: 'Probabilidade', confidence: 'medium', rule: 'contagem', evidence: ['evidência'] } },
  };
  const next = simulate(item, origin, blockers, assessment, null);
  const report = buildSuggestionReport([next], [base]);
  assert.equal(report.rows[0]?.original, null);
  assert.equal(report.rows[0]?.suggested, 'Probabilidade');
  assert.equal(report.rows[0]?.effective, null);
  assert.ok(report.rows[0]?.blockers.includes('UNKNOWN_MANUAL_HISTORY'));
  assert.equal(report.summary.versusBaseline?.newlySuggestedFields, 1);
  assert.equal(report.summary.versusBaseline?.effectiveDifference, 0);
  assert.throws(() => buildSuggestionReport([next], [{ ...base, id: 'outro' }]), /divergente/);
  const withTopic = { ...item, current: { ...item.current, topic: 'Probabilidade' } };
  const supported = simulate(withTopic, origin, blockers, {
    candidates: {}, sufficientTopic: assessment.candidates.topic,
  }, null);
  const unspecific = simulate(withTopic, origin, blockers, { candidates: {} }, null);
  assert.equal(buildSuggestionReport([supported]).summary.depth.TOPICO_ESPECIFICO_SUFICIENTE, 1);
  assert.equal(buildSuggestionReport([unspecific]).summary.depth.PROFUNDIDADE_INDETERMINADA, 1);
});
