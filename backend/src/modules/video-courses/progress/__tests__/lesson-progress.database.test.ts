/** Progresso em Postgres real, pelas rotas do aluno: upsert/concorrência, crédito sem inflar, 90%, ended, aula sem duração, resume, isolamento, progresso preservado sem matrícula. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../../core/errors/error-handler.js';
import { FakeCourseVideoStorage } from '../../__tests__/helpers/fake-course-video-storage.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;

test('progresso do aluno: heartbeat grava, rotas devolvem progresso/resume, regras de crédito e conclusão, isolamento entre alunos', { skip }, async () => {
  process.env.DATABASE_URL = url!;
  const { prisma } = await import('../../../../lib/prisma.js');
  const { studentVideoCoursesRoutes } = await import('../../student-video-courses.routes.js');
  const id = () => randomUUID();
  const ids = { tUser: id(), teacher: id(), course: id(), mod: id(), l1: id(), l2: id(), v1: id(), v2: id(), sUser: id(), s: id(), oUser: id(), o: id() };
  const run = ids.course.slice(0, 8);
  const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  await x(`INSERT INTO teachers (id, status, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, 'active', $2::uuid, 'Prof', $3, $3, 'a', $3, now(), now())`, ids.teacher, ids.tUser, `p-${run}`);
  await x(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now()), ($4::uuid, $5::uuid, 'Outro', $6, now())`, ids.s, ids.sUser, `a-${run}@exemplo.com`, ids.o, ids.oUser, `o-${run}@exemplo.com`);
  await x(`INSERT INTO video_courses (id, teacher_id, title, status, price_cents, updated_at) VALUES ($1::uuid, $2::uuid, 'Curso P', 'PUBLISHED', 86304, now())`, ids.course, ids.teacher);
  await x(`INSERT INTO video_course_modules (id, course_id, title, position, updated_at) VALUES ($1::uuid, $2::uuid, 'M', 1, now())`, ids.mod, ids.course);
  await x(`INSERT INTO video_course_lessons (id, module_id, title, position, duration_seconds, updated_at) VALUES ($1::uuid, $3::uuid, 'Aula 1', 1, 600, now()), ($2::uuid, $3::uuid, 'Aula 2 (sem duração)', 2, NULL, now())`, ids.l1, ids.l2, ids.mod);
  for (const [v, l] of [[ids.v1, ids.l1], [ids.v2, ids.l2]]) await x(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, output_key, updated_at) VALUES ($1::uuid, $2::uuid, 1, $3, 'video/mp4', 'a.mp4', now(), 'UPLOADED', 'READY', $4, now())`, v, l, `src/${v}`, `hls/${v}/index.m3u8`);
  await x(`INSERT INTO video_course_enrollments (id, student_id, course_id, status, starts_at, updated_at) VALUES ($1::uuid, $2::uuid, $4::uuid, 'ACTIVE', now() - interval '1 day', now()), ($3::uuid, $5::uuid, $4::uuid, 'ACTIVE', now() - interval '1 day', now())`, id(), ids.s, id(), ids.course, ids.o);

  let clock = new Date(); const now = () => clock; const advance = (s: number) => { clock = new Date(clock.getTime() + s * 1000); };
  const build = async (userId: string) => {
    const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
    await app.register(async (a) => studentVideoCoursesRoutes(a, { db: prisma as never, now, storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'teste' }, courseVideoStorage: new FakeCourseVideoStorage(), auth: async (request: any) => { request.user = { id: userId, role: 'student' }; } }), { prefix: '/c' });
    return app;
  };
  const aluno = await build(ids.sUser), outro = await build(ids.oUser);
  const hb = (app: any, lesson: string, body: object) => app.inject({ method: 'POST', url: `/c/${ids.course}/lessons/${lesson}/playback/heartbeat`, payload: body });
  const list = async (app: any) => (await app.inject({ method: 'GET', url: '/c/' })).json().data.find((c: any) => c.id === ids.course);
  const detail = async (app: any) => (await app.inject({ method: 'GET', url: `/c/${ids.course}` })).json().data;
  const playback = async (app: any, lesson: string) => (await app.inject({ method: 'GET', url: `/c/${ids.course}/lessons/${lesson}/playback` })).json().data;
  const dbRow = (student: string, lesson: string) => prisma.videoCourseLessonProgress.findUnique({ where: { studentId_lessonId: { studentId: student, lessonId: lesson } } });
  try {
    // sem progresso: Começar na 1ª aula
    let c = await list(aluno);
    assert.deepEqual(c.progress, { completedLessons: 0, lessonCount: 2, percent: 0, hasProgress: false, resume: { lessonId: ids.l1, positionSeconds: 0 } });
    assert.equal((await playback(aluno, ids.l1)).resumePositionSeconds, 0);

    // 8 pulsos simultâneos do mesmo aluno/aula: exatamente 1 aceito, 7 recusados, crédito único
    const burst = await Promise.all(Array.from({ length: 8 }, () => hb(aluno, ids.l1, { positionSeconds: 100, watchedSeconds: 100 })));
    assert.equal(burst.filter((r) => r.statusCode === 204).length, 1); assert.equal(burst.filter((r) => r.statusCode === 429).length, 7);
    let r1 = (await dbRow(ids.s, ids.l1))!; assert.equal(r1.watchedSeconds, 100); assert.equal(r1.positionSeconds, 100);
    assert.equal((await prisma.videoCourseLessonProgress.count({ where: { studentId: ids.s, lessonId: ids.l1 } })), 1);

    // crédito não infla: 60 s depois, pulso "de 3000 s" credita 62
    advance(60); assert.equal((await hb(aluno, ids.l1, { positionSeconds: 200, watchedSeconds: 3_000 })).statusCode, 204);
    r1 = (await dbRow(ids.s, ids.l1))!; assert.equal(r1.watchedSeconds, 162); assert.equal(r1.positionSeconds, 200); assert.equal(r1.completedAt, null);

    // leituras: resume na aula 1 na posição 200; detalhe com progresso da aula; playback com resumePositionSeconds
    c = await list(aluno); assert.deepEqual(c.progress, { completedLessons: 0, lessonCount: 2, percent: 0, hasProgress: true, resume: { lessonId: ids.l1, positionSeconds: 200 } });
    const d = await detail(aluno); const lessons = d.modules[0].lessons;
    assert.deepEqual(lessons[0].progress, { positionSeconds: 200, watchedSeconds: 162, completed: false, completedAt: null }); assert.equal(lessons[1].progress.completed, false);
    assert.deepEqual(d.progress, c.progress); assert.equal((await playback(aluno, ids.l1)).resumePositionSeconds, 200);

    // isolamento: o outro aluno não vê nada disso e a retomada dele é 0
    const oc = await list(outro); assert.deepEqual(oc.progress, { completedLessons: 0, lessonCount: 2, percent: 0, hasProgress: false, resume: { lessonId: ids.l1, positionSeconds: 0 } });
    assert.equal((await playback(outro, ids.l1)).resumePositionSeconds, 0); assert.equal((await detail(outro)).modules[0].lessons[0].progress.watchedSeconds, 0);

    // 90% do tempo creditado conclui (162 + 400 = 562 ≥ 540): posição vira ≥95% -> retomada zera
    advance(400); assert.equal((await hb(aluno, ids.l1, { positionSeconds: 590, watchedSeconds: 400 })).statusCode, 204);
    r1 = (await dbRow(ids.s, ids.l1))!; assert.ok(r1.completedAt, 'concluída por tempo'); assert.equal(r1.watchedSeconds, 562);
    c = await list(aluno); assert.deepEqual(c.progress, { completedLessons: 1, lessonCount: 2, percent: 50, hasProgress: true, resume: { lessonId: ids.l2, positionSeconds: 0 } });
    assert.equal((await playback(aluno, ids.l1)).resumePositionSeconds, 0); assert.equal((await detail(aluno)).modules[0].lessons[0].progress.completed, true);

    // aula sem duração: tempo nunca conclui; ended conclui; curso 100% => resume null
    advance(60); await hb(aluno, ids.l2, { positionSeconds: 5_000, watchedSeconds: 60 });
    assert.equal((await dbRow(ids.s, ids.l2))!.completedAt, null);
    advance(60); assert.equal((await hb(aluno, ids.l2, { positionSeconds: 5_200, watchedSeconds: 10, ended: true })).statusCode, 204);
    assert.ok((await dbRow(ids.s, ids.l2))!.completedAt);
    c = await list(aluno); assert.deepEqual(c.progress, { completedLessons: 2, lessonCount: 2, percent: 100, hasProgress: true, resume: null });

    // ended logo após um pulso (<20 s): aceito (204) sem creditar tempo
    advance(60); await hb(outro, ids.l1, { positionSeconds: 30, watchedSeconds: 30 });
    advance(5); assert.equal((await hb(outro, ids.l1, { positionSeconds: 31, watchedSeconds: 500 })).statusCode, 429);
    assert.equal((await hb(outro, ids.l1, { positionSeconds: 590, watchedSeconds: 500, ended: true })).statusCode, 204);
    const orow = (await dbRow(ids.o, ids.l1))!; assert.equal(orow.watchedSeconds, 30); assert.ok(orow.completedAt);
    assert.equal(await prisma.videoCourseLessonProgress.count({ where: { lessonId: ids.l1 } }), 2); // uma linha por aluno+aula

    // o progresso fica gravado mesmo se a matrícula acabar (o acesso segue a regra atual)
    await x(`UPDATE video_course_enrollments SET status = 'REVOKED', revoked_at = now() WHERE student_id = $1::uuid`, ids.s);
    assert.equal((await aluno.inject({ method: 'GET', url: `/c/${ids.course}` })).statusCode, 404);
    assert.ok(await dbRow(ids.s, ids.l1)); assert.ok(await dbRow(ids.s, ids.l2));
  } finally {
    await x(`DELETE FROM video_course_lesson_progress WHERE course_id = $1::uuid`, ids.course); await x(`DELETE FROM video_course_enrollments WHERE course_id = $1::uuid`, ids.course);
    await x(`DELETE FROM video_courses WHERE id = $1::uuid`, ids.course); await x(`DELETE FROM students WHERE id IN ($1::uuid, $2::uuid)`, ids.s, ids.o); await x(`DELETE FROM teachers WHERE id = $1::uuid`, ids.teacher);
    await prisma.$disconnect();
  }
});
