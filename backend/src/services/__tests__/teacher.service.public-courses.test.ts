import assert from 'node:assert/strict';
import test from 'node:test';
import { TeacherService } from '../teacher.service.js';
import { PublicTeacherProfileCache } from '../../cache/public-teacher-profile.cache.js';

const profile = { pageSlug: 'joao-professor', username: 'joao', fullName: 'João Professor', monitors: [] };
const courseRow = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, title: `Curso ${id}`, description: null, coverKey: null, priceCents: 86304, monitorId: 'm1',
  monitor: { name: 'Monitor' }, modules: [{ _count: { lessons: 4 } }], comboExtraAnnualCents: 19200, ...overrides,
});

function makeService(opts: { courses?: unknown[]; coursesError?: boolean; cache?: PublicTeacherProfileCache } = {}) {
  const calls = { courses: 0 };
  const repository = {
    async findPublicBySlug() { return structuredClone(profile); },
    async findPublicCoursesByPageSlug() {
      calls.courses += 1;
      if (opts.coursesError) throw new Error('db down');
      return opts.courses ?? [];
    },
  };
  return { service: new TeacherService(repository as any, opts.cache), calls };
}

test('allowlist vazia: resposta idêntica à atual, sem chave courses', async () => {
  delete process.env.PUBLIC_COURSES_ENABLED_TEACHERS;
  const { service, calls } = makeService({ courses: [courseRow('a')] });
  const result = await service.findPublicProfile('joao-professor');
  assert.deepEqual(result, profile);
  assert.equal('courses' in (result as object), false);
  assert.equal(calls.courses, 0);
});

test('professor listado vê os cursos publicados com combo e purchasable com os valores da tabela', async () => {
  process.env.PUBLIC_COURSES_ENABLED_TEACHERS = 'joao';
  const { service } = makeService({ courses: [courseRow('a'), courseRow('b', { comboExtraAnnualCents: null })] });
  const result = await service.findPublicProfile('joao-professor') as any;
  assert.equal(result.courses.length, 2);
  assert.equal(result.courses[0].combo.annualPriceCents, 119880);
  assert.equal(result.courses[0].combo.annualInstallmentCents, 9990);
  assert.equal(result.courses[0].combo.monthlyPriceCents, 14990);
    assert.equal(result.courses[1].combo, null);
  assert.ok(result.courses.every((course: any) => course.purchasable === true));
  delete process.env.PUBLIC_COURSES_ENABLED_TEACHERS;
});

test('curso com preço gravado zerado (espelho antigo) continua na vitrine com o preço da tabela', async () => {
  process.env.PUBLIC_COURSES_ENABLED_TEACHERS = 'joao';
  const { service } = makeService({ courses: [courseRow('a', { priceCents: 0 }), courseRow('b')] });
  const result = await service.findPublicProfile('joao-professor') as any;
  assert.deepEqual(result.courses.map((c: any) => [c.id, c.annualPriceCents]), [['a', 86304], ['b', 86304]]);
  delete process.env.PUBLIC_COURSES_ENABLED_TEACHERS;
});

test('outro professor (fora da allowlist) não recebe cursos', async () => {
  process.env.PUBLIC_COURSES_ENABLED_TEACHERS = 'maria';
  const { service, calls } = makeService({ courses: [courseRow('a')] });
  const result = await service.findPublicProfile('joao-professor');
  assert.equal('courses' in (result as object), false);
  assert.equal(calls.courses, 0);
  delete process.env.PUBLIC_COURSES_ENABLED_TEACHERS;
});

test('falha na consulta de cursos devolve courses vazio sem derrubar o perfil', async () => {
  process.env.PUBLIC_COURSES_ENABLED_TEACHERS = 'joao';
  const { service } = makeService({ coursesError: true });
  const result = await service.findPublicProfile('joao-professor') as any;
  assert.equal(result.fullName, 'João Professor');
  assert.deepEqual(result.courses, []);
  delete process.env.PUBLIC_COURSES_ENABLED_TEACHERS;
});

test('cache do perfil não guarda cursos', async () => {
  process.env.PUBLIC_COURSES_ENABLED_TEACHERS = 'joao';
  const cache = new PublicTeacherProfileCache();
  const { service } = makeService({ courses: [courseRow('a')], cache });
  await service.findPublicProfile('joao-professor');
  const cached = await cache.get<any>('joao-professor');
  assert.ok(cached);
  assert.equal('courses' in cached, false);
  delete process.env.PUBLIC_COURSES_ENABLED_TEACHERS;
});
