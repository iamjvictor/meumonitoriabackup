import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../../core/errors/error-handler.js';
import { courseEnrollmentRoutes } from '../course-enrollments.routes.js';

const courseId = '11111111-1111-4111-8111-111111111111';
const otherCourse = '99999999-9999-4999-8999-999999999999';
const studentId = '33333333-3333-4333-8333-333333333333';
const T0 = new Date('2026-12-13T12:00:00Z');

function fakeDb() {
  const rows: any[] = []; let seq = 0;
  const courses: Record<string, { id: string; status: string; owner: string }> = { [courseId]: { id: courseId, status: 'PUBLISHED', owner: 'teacher-user' }, [otherCourse]: { id: otherCourse, status: 'DRAFT', owner: 'outro-prof' } };
  const students: Record<string, any> = { 'aluno@exemplo.com': { id: studentId, fullName: 'Aluno Teste', email: 'aluno@exemplo.com' } };
  const db = {
    videoCourse: { async findFirst({ where }: any) { const c = courses[where.id]; if (!c) return null; if (where.teacher && where.teacher.userId !== c.owner) return null; return { id: c.id, status: c.status }; } },
    student: { async findUnique({ where }: any) { return students[where.email] ?? null; } },
    videoCourseEnrollment: {
      async findUnique({ where }: any) { const k = where.studentId_courseId; return rows.find((r) => r.studentId === k.studentId && r.courseId === k.courseId) ?? null; },
      async create({ data }: any) { const row = { id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, revokedAt: null, createdAt: new Date(), ...data }; rows.push(row); return row; },
      async update({ where, data }: any) { const row = rows.find((r) => r.id === where.id)!; Object.assign(row, data); return row; },
      async findFirst({ where }: any) { return rows.find((r) => r.id === where.id && r.courseId === where.courseId) ?? null; },
      async findMany({ where }: any) { return rows.filter((r) => r.courseId === where.courseId).map((r) => ({ ...r, student: students['aluno@exemplo.com'] })); },
    },
  };
  return { db, rows };
}
async function app(user: { id: string; role?: string } | null, d = fakeDb()) {
  const a = Fastify(); a.setErrorHandler(createErrorHandler(() => undefined));
  await a.register(courseEnrollmentRoutes, { db: d.db as never, now: () => T0, auth: async (request: any) => { request.user = user; } });
  return { a, ...d };
}
const post = (a: any, id: string, payload: unknown) => a.inject({ method: 'POST', url: `/${id}/enrollments`, payload });

test('professor dono concede por e-mail: 201, depois 200 idempotente (1 linha)', async () => {
  const { a, rows } = await app({ id: 'teacher-user', role: 'teacher' });
  const first = await post(a, courseId, { studentEmail: ' Aluno@Exemplo.com ' });
  assert.equal(first.statusCode, 201); assert.equal(first.json().data.outcome, 'created'); assert.equal(first.json().data.status, 'ACTIVE');
  const again = await post(a, courseId, { studentEmail: 'aluno@exemplo.com' });
  assert.equal(again.statusCode, 200); assert.equal(again.json().data.outcome, 'unchanged'); assert.equal(rows.length, 1);
});
test('curso de outro professor: 404 sem revelar; aluno logado: 403; sem sessão: 401', async () => {
  assert.equal((await post((await app({ id: 'teacher-user', role: 'teacher' })).a, otherCourse, { studentEmail: 'aluno@exemplo.com' })).statusCode, 404);
  assert.equal((await post((await app({ id: 's', role: 'student' })).a, courseId, { studentEmail: 'aluno@exemplo.com' })).statusCode, 403);
  assert.equal((await post((await app(null)).a, courseId, { studentEmail: 'aluno@exemplo.com' })).statusCode, 401);
  assert.equal((await post((await app({ id: 'teacher-user', role: 'teacher' })).a, 'nao-e-uuid', { studentEmail: 'aluno@exemplo.com' })).statusCode, 404);
});
test('admin concede em qualquer curso', async () => {
  const { a, rows } = await app({ id: 'adm', role: 'admin' });
  assert.equal((await post(a, otherCourse, { studentEmail: 'aluno@exemplo.com' })).statusCode, 201); assert.equal(rows[0].courseId, otherCourse);
});
test('validação: e-mail inválido/campo extra 422; aluno inexistente 404; término no passado 422', async () => {
  const { a, rows } = await app({ id: 'teacher-user', role: 'teacher' });
  assert.equal((await post(a, courseId, { studentEmail: 'x' })).statusCode, 422);
  assert.equal((await post(a, courseId, { studentEmail: 'aluno@exemplo.com', status: 'ACTIVE' })).statusCode, 422);
  const missing = await post(a, courseId, { studentEmail: 'ninguem@exemplo.com' }); assert.equal(missing.statusCode, 404); assert.equal(missing.json().error.code, 'STUDENT_NOT_FOUND');
  assert.equal((await post(a, courseId, { studentEmail: 'aluno@exemplo.com', endsAt: '2026-01-01T00:00:00.000Z' })).statusCode, 422);
  assert.equal(rows.length, 0);
});
test('lista e revoga; revogar de novo continua 200; matrícula de outro curso 404', async () => {
  const { a, rows } = await app({ id: 'teacher-user', role: 'teacher' });
  const id = (await post(a, courseId, { studentEmail: 'aluno@exemplo.com' })).json().data.id;
  const list = await a.inject({ method: 'GET', url: `/${courseId}/enrollments` });
  assert.equal(list.statusCode, 200); assert.equal(list.json().data.length, 1); assert.equal(list.json().data[0].studentEmail, 'aluno@exemplo.com');
  const del = await a.inject({ method: 'DELETE', url: `/${courseId}/enrollments/${id}` });
  assert.equal(del.statusCode, 200); assert.equal(rows[0].status, 'REVOKED'); assert.equal(del.json().data.alreadyRevoked, false);
  const del2 = await a.inject({ method: 'DELETE', url: `/${courseId}/enrollments/${id}` });
  assert.equal(del2.statusCode, 200); assert.equal(del2.json().data.alreadyRevoked, true);
  assert.equal((await a.inject({ method: 'DELETE', url: `/${otherCourse}/enrollments/${id}` })).statusCode, 404);
  assert.equal((await post(a, courseId, { studentEmail: 'aluno@exemplo.com' })).json().data.outcome, 'reactivated');
});
