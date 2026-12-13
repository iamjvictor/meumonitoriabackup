import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPublicCourseItem,
  isTeacherListedForPublicCourses,
  monthlyReferenceCents,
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
});

test('allowlist aceita usernames separados por vírgula, sem diferenciar maiúsculas', () => {
  const env = { PUBLIC_COURSES_ENABLED_TEACHERS: ' Joao , maria ,' } as any;
  assert.equal(isTeacherListedForPublicCourses('joao', env), true);
  assert.equal(isTeacherListedForPublicCourses('MARIA', env), true);
  assert.equal(isTeacherListedForPublicCourses('outro', env), false);
  assert.equal(isTeacherListedForPublicCourses(null, env), false);
});

test('referência mensal = ceil(anual × 5 / 48) em inteiros', () => {
  assert.equal(monthlyReferenceCents(86304), 8990);
  assert.equal(monthlyReferenceCents(105504), 10990);
  assert.equal(monthlyReferenceCents(1), 1);
  assert.equal(monthlyReferenceCents(48), 5);
  assert.equal(monthlyReferenceCents(47), 5);
});

test('curso sem extra de combo devolve combo null e purchasable false', () => {
  const item = buildPublicCourseItem(row(), null);
  assert.equal(item.combo, null);
  assert.equal(item.purchasable, false);
  assert.equal(item.annualPriceCents, 86304);
  assert.equal(item.monthlyReferenceCents, 8990);
  assert.equal(item.lessonCount, 5);
});

test('combo = curso + extra quando a coluna tem valor', () => {
  const item = buildPublicCourseItem(row({ comboExtraAnnualCents: 19200 }), 'https://x');
  assert.equal(item.combo!.annualPriceCents, 105504);
  assert.equal(item.combo!.monthlyReferenceCents, 10990);
  assert.equal(item.combo!.purchasable, false); // sem política não há cotação
  assert.equal(item.coverUrl, 'https://x');
});

test('item não expõe divisão professor/plataforma', () => {
  const item = buildPublicCourseItem(row({ comboExtraAnnualCents: 19200 }), null) as Record<string, unknown>;
  for (const key of ['teacherShareCents', 'platformShareCents', 'teacherCents', 'platformCents', 'priceCents']) {
    assert.equal(key in item, false, key);
  }
});
