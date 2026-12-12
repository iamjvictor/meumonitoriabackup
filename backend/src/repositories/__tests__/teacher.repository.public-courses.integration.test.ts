import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { prisma } from '../../lib/prisma.js';
import { TeacherRepository } from '../teacher.repository.js';

// Integração com Postgres descartável (banco de teste). Recusa rodar fora de banco com "test" no nome.
const dbName = new URL(process.env.DATABASE_URL ?? 'http://x/').pathname.replace('/', '');
const enabled = /test/i.test(dbName);

const suffix = randomUUID().slice(0, 8);
const slugA = `vitrine-a-${suffix}`;
const slugB = `vitrine-b-${suffix}`;

async function seedTeacher(slug: string, label: string) {
  return prisma.teacher.create({
    data: {
      userId: randomUUID(), fullName: `Prof ${label}`, email: `${slug}@example.test`, username: slug,
      area: 'Teste', pageSlug: slug, termsAcceptedAt: new Date(), status: 'ACTIVE',
    } as any,
  });
}

async function seedMonitor(teacherId: string, status: string, name: string) {
  return prisma.monitor.create({ data: { teacherId, name, status, priceCents: 5990 } as any });
}

async function seedCourse(teacherId: string, monitorId: string | null, opts: { status?: string; hidden?: boolean; title: string }) {
  const course = await prisma.videoCourse.create({
    data: {
      teacherId, monitorId, title: opts.title, priceCents: 86304,
      status: opts.status ?? 'PUBLISHED', hiddenAt: opts.hidden ? new Date() : null,
    } as any,
  });
  const module = await prisma.videoCourseModule.create({ data: { courseId: course.id, title: 'M1', position: 1 } as any });
  await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'L1', position: 1 } as any });
  await prisma.videoCourseLesson.create({ data: { moduleId: module.id, title: 'L2', position: 2 } as any });
  return course;
}

test('consulta pública de cursos respeita status, ocultação, monitor e professor', { skip: !enabled && 'DATABASE_URL precisa apontar para banco de teste' }, async (t) => {
  const teacherA = await seedTeacher(slugA, 'A');
  const teacherB = await seedTeacher(slugB, 'B');
  const monitorA = await seedMonitor(teacherA.id, 'PUBLISHED', 'Monitor A');
  const monitorADraft = await seedMonitor(teacherA.id, 'DRAFT', 'Monitor A rascunho');
  const monitorB = await seedMonitor(teacherB.id, 'PUBLISHED', 'Monitor B');
  try {
    const ok1 = await seedCourse(teacherA.id, monitorA.id, { title: 'Publicado 1' });
    const ok2 = await seedCourse(teacherA.id, monitorA.id, { title: 'Publicado 2' });
    const hidden = await seedCourse(teacherA.id, monitorA.id, { title: 'Oculto', hidden: true });
    const draft = await seedCourse(teacherA.id, monitorA.id, { title: 'Rascunho', status: 'DRAFT' });
    const monitorDown = await seedCourse(teacherA.id, monitorADraft.id, { title: 'Monitor despublicado' });
    const noMonitor = await seedCourse(teacherA.id, null, { title: 'Sem monitor' });
    const other = await seedCourse(teacherB.id, monitorB.id, { title: 'Do outro professor' });
    const repo = new TeacherRepository();

    await t.test('professor A vê só os dois cursos publicados e válidos', async () => {
      const rows = await repo.findPublicCoursesByPageSlug(slugA);
      const ids = rows.map((r) => r.id).sort();
      assert.deepEqual(ids, [ok1.id, ok2.id].sort());
      assert.ok(!ids.includes(hidden.id) && !ids.includes(draft.id) && !ids.includes(monitorDown.id) && !ids.includes(noMonitor.id));
      assert.ok(!ids.includes(other.id));
      const lessons = rows.reduce((sum, r) => sum + r.modules.reduce((s, m) => s + m._count.lessons, 0), 0);
      assert.equal(lessons, 4);
    });

    await t.test('professor B vê só o próprio curso', async () => {
      const rows = await repo.findPublicCoursesByPageSlug(slugB);
      assert.deepEqual(rows.map((r) => r.id), [other.id]);
    });
  } finally {
    await prisma.videoCourse.deleteMany({ where: { teacherId: { in: [teacherA.id, teacherB.id] } } });
    await prisma.monitor.deleteMany({ where: { teacherId: { in: [teacherA.id, teacherB.id] } } });
    await prisma.teacher.deleteMany({ where: { id: { in: [teacherA.id, teacherB.id] } } });
    await prisma.$disconnect();
  }
});
