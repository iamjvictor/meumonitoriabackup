/** V4: concessão mínima de matrícula por curso (professor dono ou admin). Sem pagamento: o V5 reaproveita o mesmo serviço. */
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AppError } from '../../../core/errors/app-error.js';
import { prisma } from '../../../lib/prisma.js';
import { authMiddleware } from '../../../middleware/auth.middleware.js';
import { grantCourseEnrollment, revokeCourseEnrollment } from './course-enrollment.service.js';

type Dependencies = { db?: PrismaClient; auth?: typeof authMiddleware; now?: () => Date };
const uuid = z.string().uuid();
const grantBody = z.object({ studentEmail: z.string().trim().toLowerCase().email().max(254), endsAt: z.string().datetime().nullable().optional() }).strict();

function fail(code: string, statusCode: number, publicMessage: string): never {
  throw new AppError({ code, statusCode, publicMessage });
}

export async function courseEnrollmentRoutes(app: FastifyInstance, dependencies: Dependencies = {}) {
  const db = (dependencies.db ?? prisma) as any;
  const now = dependencies.now ?? (() => new Date());
  app.addHook('onRequest', dependencies.auth ?? authMiddleware);

  /** Professor só mexe nos próprios cursos; admin em qualquer um. Curso alheio responde 404 (não revela existência). */
  async function manageableCourse(request: { user?: { id: string; role?: string } | null }, courseId: string) {
    if (!request.user) fail('UNAUTHENTICATED', 401, 'Sessão obrigatória.');
    const role = request.user.role?.toLowerCase();
    if (role !== 'teacher' && role !== 'admin') fail('FORBIDDEN', 403, 'Somente professores e administradores podem gerenciar matrículas.');
    if (!uuid.safeParse(courseId).success) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    const course = await db.videoCourse.findFirst({ where: role === 'admin' ? { id: courseId } : { id: courseId, teacher: { userId: request.user.id } }, select: { id: true, status: true } });
    if (!course) fail('COURSE_NOT_FOUND', 404, 'Curso não encontrado.');
    return course as { id: string; status: string };
  }
  const shape = (row: any) => ({ id: row.id, studentId: row.studentId, status: row.status, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt ? row.endsAt.toISOString() : null, revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null });

  app.get('/:courseId/enrollments', async (request) => {
    const { courseId } = request.params as { courseId: string };
    await manageableCourse(request, courseId);
    const rows = await db.videoCourseEnrollment.findMany({ where: { courseId }, orderBy: { createdAt: 'desc' }, take: 500, include: { student: { select: { fullName: true, email: true } } } });
    return { data: rows.map((row: any) => ({ ...shape(row), studentName: row.student?.fullName ?? null, studentEmail: row.student?.email ?? null })) };
  });

  app.post('/:courseId/enrollments', async (request, reply) => {
    const { courseId } = request.params as { courseId: string };
    const course = await manageableCourse(request, courseId);
    const parsed = grantBody.safeParse(request.body);
    if (!parsed.success) fail('VALIDATION_ERROR', 422, 'Informe o e-mail do aluno e, se quiser, a data de término.');
    const student = await db.student.findUnique({ where: { email: parsed.data.studentEmail }, select: { id: true, fullName: true, email: true } });
    if (!student) fail('STUDENT_NOT_FOUND', 404, 'Nenhum aluno cadastrado com este e-mail. Peça para a pessoa criar a conta de aluno primeiro.');
    let result;
    try {
      result = await grantCourseEnrollment(db, { studentId: student.id, courseId: course.id, endsAt: parsed.data.endsAt === undefined ? undefined : parsed.data.endsAt === null ? null : new Date(parsed.data.endsAt), now: now() });
    } catch (error) {
      if (error instanceof RangeError) fail('ENROLLMENT_ENDS_IN_PAST', 422, 'A data de término precisa ser futura.');
      throw error;
    }
    return reply.code(result.outcome === 'created' ? 201 : 200).send({ data: { ...shape(result.enrollment), outcome: result.outcome, studentName: student.fullName, studentEmail: student.email } });
  });

  app.delete('/:courseId/enrollments/:enrollmentId', async (request) => {
    const { courseId, enrollmentId } = request.params as { courseId: string; enrollmentId: string };
    const course = await manageableCourse(request, courseId);
    if (!uuid.safeParse(enrollmentId).success) fail('ENROLLMENT_NOT_FOUND', 404, 'Matrícula não encontrada.');
    const enrollment = await db.videoCourseEnrollment.findFirst({ where: { id: enrollmentId, courseId: course.id }, select: { studentId: true } });
    if (!enrollment) fail('ENROLLMENT_NOT_FOUND', 404, 'Matrícula não encontrada.');
    const result = await revokeCourseEnrollment(db, { studentId: enrollment.studentId, courseId: course.id, now: now() });
    return { data: { revoked: true, alreadyRevoked: !result.revoked } };
  });
}
