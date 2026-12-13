/**
 * V4 (Postgres real): concessão cria a VideoCourseEnrollment e o aluno passa a acessar o curso (lista, detalhe, playback);
 * revogar bloqueia na hora; conceder de novo reativa; outro aluno nunca vê. Roda com VIDEO_TEST_DATABASE_URL (descartável).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../../core/errors/error-handler.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;

test('concessão cria matrícula e libera o aluno; revogação bloqueia; reativação libera de novo', { skip }, async () => {
  process.env.DATABASE_URL = url!;
  const { prisma } = await import('../../../../lib/prisma.js');
  const { courseEnrollmentRoutes } = await import('../course-enrollments.routes.js');
  const { studentVideoCoursesRoutes } = await import('../../student-video-courses.routes.js');
  const id = () => randomUUID();
  const ids = { teacherUser: id(), teacher: id(), course: id(), module: id(), lesson: id(), video: id(), studentUser: id(), student: id(), otherUser: id(), other: id() };
  const email = `aluno-${ids.student}@exemplo.com`;
  const run = ids.course.slice(0, 8);
  const exec = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  await exec(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, $2::uuid, 'Prof', $3, $3, 'a', $3, now(), now())`, ids.teacher, ids.teacherUser, `prof-${run}`);
  await exec(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now()), ($4::uuid, $5::uuid, 'Outro', $6, now())`, ids.student, ids.studentUser, email, ids.other, ids.otherUser, `outro-${run}@exemplo.com`);
  await exec(`INSERT INTO video_courses (id, teacher_id, title, status, updated_at) VALUES ($1::uuid, $2::uuid, 'Curso V4', 'PUBLISHED', now())`, ids.course, ids.teacher);
  await exec(`INSERT INTO video_course_modules (id, course_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'M', now())`, ids.module, ids.course);
  await exec(`INSERT INTO video_course_lessons (id, module_id, title, updated_at) VALUES ($1::uuid, $2::uuid, 'L', now())`, ids.lesson, ids.module);
  await exec(`INSERT INTO video_course_videos (id, lesson_id, version, storage_key, content_type, file_name, upload_expires_at, upload_status, processing_status, output_key, updated_at)
    VALUES ($1::uuid, $2::uuid, 1, $3, 'video/mp4', 'a.mp4', now(), 'UPLOADED', 'READY', $4, now())`, ids.video, ids.lesson, `src/${ids.video}`, `hls/${ids.video}/index.m3u8`);

  const build = async (user: { id: string; role: string }) => {
    const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
    await app.register(async (teacherApp) => courseEnrollmentRoutes(teacherApp, { db: prisma as never, auth: async (request: any) => { request.user = user; } }), { prefix: '/teacher' });
    await app.register(async (studentApp) => studentVideoCoursesRoutes(studentApp, { db: prisma as never, storageEnv: { COURSE_VIDEOS_GCS_BUCKET: 'teste' }, auth: async (request: any) => { request.user = user; } }), { prefix: '/student' });
    return app;
  };
  const prof = await build({ id: ids.teacherUser, role: 'teacher' });
  const aluno = await build({ id: ids.studentUser, role: 'student' });
  const outro = await build({ id: ids.otherUser, role: 'student' });
  const detail = (app: any) => app.inject({ method: 'GET', url: `/student/${ids.course}` });
  const playback = (app: any) => app.inject({ method: 'GET', url: `/student/${ids.course}/lessons/${ids.lesson}/playback` });
  const rows = async () => prisma.$queryRawUnsafe<Array<{ status: string; revoked_at: Date | null }>>(`SELECT status, revoked_at FROM video_course_enrollments WHERE course_id = $1::uuid`, ids.course);
  try {
    // antes: sem matrícula, sem acesso
    assert.equal((await detail(aluno)).statusCode, 404); assert.equal((await playback(aluno)).statusCode, 404);
    assert.deepEqual((await aluno.inject({ method: 'GET', url: '/student/' })).json().data, []);
    // concede
    const grant = await prof.inject({ method: 'POST', url: `/teacher/${ids.course}/enrollments`, payload: { studentEmail: email.toUpperCase() } });
    assert.equal(grant.statusCode, 201, grant.body); const enrollmentId = grant.json().data.id;
    assert.equal((await prof.inject({ method: 'POST', url: `/teacher/${ids.course}/enrollments`, payload: { studentEmail: email } })).statusCode, 200); // idempotente
    assert.equal((await rows()).length, 1);
    // aluno acessa; outro aluno não
    assert.equal((await detail(aluno)).statusCode, 200); assert.equal((await detail(aluno)).json().data.id ?? ids.course, ids.course);
    assert.equal((await playback(aluno)).statusCode, 200); assert.match((await playback(aluno)).json().data.playbackUrl, /index\.m3u8$/);
    assert.equal((await aluno.inject({ method: 'GET', url: '/student/' })).json().data.length, 1);
    assert.equal((await detail(outro)).statusCode, 404);
    // revoga: bloqueado na hora
    assert.equal((await prof.inject({ method: 'DELETE', url: `/teacher/${ids.course}/enrollments/${enrollmentId}` })).statusCode, 200);
    assert.equal((await detail(aluno)).statusCode, 404); assert.equal((await playback(aluno)).statusCode, 404);
    const [revoked] = await rows(); assert.equal(revoked!.status, 'REVOKED'); assert.ok(revoked!.revoked_at);
    // reativa
    const again = await prof.inject({ method: 'POST', url: `/teacher/${ids.course}/enrollments`, payload: { studentEmail: email } });
    assert.equal(again.statusCode, 200); assert.equal(again.json().data.outcome, 'reactivated');
    assert.equal((await playback(aluno)).statusCode, 200); assert.equal((await rows()).length, 1);
    // validade que já passou bloqueia (endsAt no passado direto no banco)
    await exec(`UPDATE video_course_enrollments SET ends_at = now() - interval '1 minute' WHERE course_id = $1::uuid`, ids.course);
    assert.equal((await detail(aluno)).statusCode, 404);
    // professor de outro curso não concede
    const stranger = await build({ id: randomUUID(), role: 'teacher' });
    assert.equal((await stranger.inject({ method: 'POST', url: `/teacher/${ids.course}/enrollments`, payload: { studentEmail: email } })).statusCode, 404);
  } finally {
    await exec(`DELETE FROM video_courses WHERE id = $1::uuid`, ids.course);
    await exec(`DELETE FROM students WHERE id IN ($1::uuid, $2::uuid)`, ids.student, ids.other);
    await exec(`DELETE FROM teachers WHERE id = $1::uuid`, ids.teacher);
    await prisma.$disconnect();
  }
});
