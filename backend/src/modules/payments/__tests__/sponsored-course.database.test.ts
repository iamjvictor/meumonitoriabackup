import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { prisma } from '../../../lib/prisma.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { studentVideoCoursesRoutes } from '../../video-courses/student-video-courses.routes.js';
import { CreateSponsoredSeatBatchUseCase } from '../application/commands/create-sponsored-seat-batch.use-case.js';
import { MonitorClassRepository } from '../infrastructure/persistence/monitor-class.repository.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { PrismaSponsoredSeatBatchRepository } from '../infrastructure/persistence/sponsored-seat-batch.repository.js';
import { PrismaSponsoredSeatInvitationRepository } from '../infrastructure/persistence/sponsored-seat-invitation.repository.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));
after(async () => { await prisma.$disconnect(); });

test('curso patrocinado mantém turma e vigência próprias, sem conceder monitor nem revogar matrícula direta', { skip: !canRun }, async () => {
  const key = randomUUID();
  const teacher = await prisma.teacher.create({ data: {
    userId: randomUUID(), fullName: 'Professor', email: `${key}@example.test`, username: key,
    area: 'Exatas', pageSlug: key, termsAcceptedAt: new Date(), status: 'active',
  } });
  const student = await prisma.student.create({ data: { userId: randomUUID(), fullName: 'Aluno', email: `s-${key}@example.test` } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: 'Monitor', status: 'PUBLISHED' } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id, monitorId: monitor.id, title: 'Vídeo', status: 'PUBLISHED' } });
  const repository = new PrismaSponsoredSeatBatchRepository();
  const classes = new MonitorClassRepository();
  const payments = new PaymentEventRepository();
  const checkouts: unknown[] = [];
  const checkout = new CreateSponsoredSeatBatchUseCase(repository, {
    async createHostedCheckout(input: unknown) {
      checkouts.push(input);
      return { providerCheckoutId: key, checkoutUrl: 'https://checkout.example.test', expiresAt: null };
    },
  } as never);
  const now = new Date();
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(studentVideoCoursesRoutes, {
    db: prisma, videoDelivery: null,
    auth: async (request: FastifyRequest) => { request.user = { id: student.userId, emailVerified: true, role: 'student' }; },
  });
  try {
    const ownClass = await classes.create(teacher.userId, { courseId: course.id }, 'Curso patrocinado');
    assert.ok(ownClass);
    const monitorClass = await classes.create(teacher.userId, monitor.id, ownClass.name);
    assert.ok(monitorClass);
    assert.equal(await classes.list(randomUUID(), { courseId: course.id }), null);
    assert.equal((await classes.list(teacher.userId, { courseId: course.id }))?.length, 1);
    const input = { courseId: course.id, classId: ownClass.id, interval: 'MONTHLY' as const, beneficiaryEmails: [student.email] };
    assert.equal((await checkout.quote(teacher.userId, input)).totalAmountCents, 2697);
    assert.equal((await checkout.quote(teacher.userId, { ...input, interval: 'ANNUAL' })).totalAmountCents, 25891);
    await assert.rejects(checkout.quote(randomUUID(), input), { code: 'COURSE_NOT_AVAILABLE' });
    await assert.rejects(checkout.quote(teacher.userId, { ...input, classId: monitorClass.id }), { code: 'CLASS_NOT_AVAILABLE' });
    await prisma.videoCourse.update({ where: { id: course.id }, data: { hiddenAt: now } });
    await assert.rejects(checkout.quote(teacher.userId, input), { code: 'COURSE_NOT_AVAILABLE' });
    await prisma.videoCourse.update({ where: { id: course.id }, data: { hiddenAt: null } });
    const result = await checkout.execute(teacher.userId, {
      ...input, billingType: 'PIX', expectedTotalAmountCents: 2697, idempotencyKey: key, returnBaseUrl: 'https://app.example.test',
    });
    assert.deepEqual((checkouts[0] as { splits: unknown[] }).splits, []);
    assert.equal((await app.inject({ url: `/${course.id}` })).statusCode, 404);
    const batch = await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: result.batchId } });
    assert.equal(batch.monitorId, null);
    assert.equal(batch.courseId, course.id);
    const payload = { payment: { id: key, externalReference: batch.externalReference, value: 26.97 } };
    await payments.applyPaymentEvent({ environment: 'SANDBOX', eventId: `paid-${key}`, eventType: 'PAYMENT_CONFIRMED', occurredAt: now, payload });
    const seat = await prisma.sponsoredSeat.findFirstOrThrow({ where: { batchId: batch.id } });
    const invite = new PrismaSponsoredSeatInvitationRepository(undefined, prisma, 'SANDBOX');
    const tokenHash = randomUUID();
    await invite.issue({
      teacherUserId: teacher.userId, batchId: batch.id, seatId: seat.id, tokenHash, now,
      expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
    });
    assert.equal((await invite.resolve(tokenHash, now))?.productKind, 'COURSE');
    const claimed = await invite.redeem({ studentUserId: student.userId, email: student.email, tokenHash, now });
    assert.deepEqual(claimed, { claimedCount: 1, monitorIds: [], courseIds: [course.id] });
    assert.equal((await classes.list(teacher.userId, { courseId: course.id }))?.[0]?.memberCount, 1);
    assert.equal(await prisma.studentSubscription.count({ where: { studentId: student.id } }), 0);
    assert.equal((await app.inject({ url: `/${course.id}` })).statusCode, 200);
    assert.equal((await app.inject({ url: '/' })).json().data.length, 1);
    await payments.applySubscriptionEvent({ environment: 'SANDBOX', eventId: `refund-${key}`, eventType: 'PAYMENT_REFUNDED', occurredAt: new Date(), payload: { payment: { id: key } } });
    assert.equal((await app.inject({ url: `/${course.id}` })).statusCode, 404);
    await prisma.videoCourseEnrollment.create({ data: { studentId: student.id, courseId: course.id, startsAt: now } });
    await payments.applySubscriptionEvent({ environment: 'SANDBOX', eventId: `repeat-refund-${key}`, eventType: 'PAYMENT_REFUNDED', occurredAt: new Date(), payload: { payment: { id: key } } });
    assert.equal((await app.inject({ url: `/${course.id}` })).statusCode, 200);
  } finally {
    await app.close();
    await prisma.sponsoredSeatBatch.deleteMany({ where: { courseId: course.id } });
    await prisma.videoCourse.delete({ where: { id: course.id } });
    await prisma.monitor.delete({ where: { id: monitor.id } });
    await prisma.teacher.delete({ where: { id: teacher.id } });
    await prisma.student.delete({ where: { id: student.id } });
  }
});
