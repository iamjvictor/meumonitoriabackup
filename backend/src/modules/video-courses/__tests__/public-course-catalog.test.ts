import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPublicCourseItem,
  isTeacherListedForPublicCourses,
  parsePublicCoursesAllowlist,
  type PublicCourseRow,
} from '../public-course-catalog.js';

const row = (overrides: Partial<PublicCourseRow> = {}): PublicCourseRow => ({
  id: 'c1', title: 'Curso', description: null, coverKey: null, priceCents: 86304, monitorId: 'm1',
  monitor: { name: 'Monitor' }, modules: [{ _count: { lessons: 3 } }, { _count: { lessons: 2 } }], ...overrides,
});

test('allowlist vazia ou ausente não lista ninguém', () => {
  assert.equal(parsePublicCoursesAllowlist(undefined).size, 0);
  assert.equal(parsePublicCoursesAllowlist('').size, 0);
  assert.equal(isTeacherListedForPublicCourses('joao', { PUBLIC_COURSES_ENABLED_TEACHERS: '' } as any), false);
  assert.equal(isTeacherListedForPublicCourses('qualquer', { PUBLIC_COURSES_ENABLED_TEACHERS: '*' } as any), true);
  assert.equal(isTeacherListedForPublicCourses(undefined, { PUBLIC_COURSES_ENABLED_TEACHERS: '*' } as any), false);
});

test('allowlist aceita usernames separados por vírgula, sem diferenciar maiúsculas', () => {
  const env = { PUBLIC_COURSES_ENABLED_TEACHERS: ' Joao , maria ,' } as any;
  assert.equal(isTeacherListedForPublicCourses('joao', env), true);
  assert.equal(isTeacherListedForPublicCourses('MARIA', env), true);
  assert.equal(isTeacherListedForPublicCourses('outro', env), false);
  assert.equal(isTeacherListedForPublicCourses(null, env), false);
});

test('curso sem combo ligado devolve combo null, com os preços da tabela padrão', () => {
  const item = buildPublicCourseItem(row(), null);
  assert.equal(item.combo, null);
  assert.equal(item.purchasable, true);
  assert.equal(item.annualPriceCents, 86304);
  assert.equal(item.annualInstallmentCents, 7192);
  assert.equal(item.monthlyPriceCents, 8990);
  assert.equal(item.monthlyReferenceCents, 8990);
  assert.equal(item.lessonCount, 5);
});

test('preço gravado no curso (espelho) não muda a vitrine: sempre a tabela', () => {
  const item = buildPublicCourseItem(row({ priceCents: 12345, comboExtraAnnualCents: 1 }), null);
  assert.equal(item.annualPriceCents, 86304);
  assert.equal(item.combo!.annualPriceCents, 119880);
});

test('combo ligado usa a tabela do combo: 12x R$ 99,90 = R$ 1.198,80 e mensal R$ 149,90', () => {
  const item = buildPublicCourseItem(row({ comboExtraAnnualCents: 33576 }), 'https://x');
  assert.equal(item.combo!.annualPriceCents, 119880);
  assert.equal(item.combo!.annualInstallmentCents, 9990);
  assert.equal(item.combo!.monthlyPriceCents, 14990);
  assert.equal(item.combo!.purchasable, true);
  assert.deepEqual(item.combo!.purchasableByPeriod, { MONTHLY: true, ANNUAL: true });
  assert.equal(item.coverUrl, 'https://x');
});

test('combo ligado sem monitor do mesmo professor não é comprável', () => {
  const item = buildPublicCourseItem(row({ comboExtraAnnualCents: 33576, monitor: null }), null);
  assert.equal(item.combo!.purchasable, false);
});

test('item não expõe divisão professor/plataforma', () => {
  const item = buildPublicCourseItem(row({ comboExtraAnnualCents: 33576 }), null) as Record<string, unknown>;
  for (const key of ['teacherShareCents', 'platformShareCents', 'teacherCents', 'platformCents', 'priceCents']) {
    assert.equal(key in item, false, key);
  }
});
