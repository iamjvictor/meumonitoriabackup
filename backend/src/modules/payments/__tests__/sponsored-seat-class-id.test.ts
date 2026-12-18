import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { AppError } from '../../../core/errors/app-error.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';

// Run with: node --experimental-test-module-mocks --import tsx --import ./src/core/tasks/__tests__/test-env.ts --test <this file>
const authUrl = new URL('../../../middleware/auth.middleware.js', import.meta.url).href;
const canMock = typeof mock.module === 'function';
if (canMock) mock.module(authUrl, { namedExports: { authMiddleware: async (request: { headers: Record<string, unknown>; user: unknown }) => {
  const raw = request.headers['x-test-user'];
  if (typeof raw !== 'string') throw new AppError({ code: 'UNAUTHENTICATED', statusCode: 401, publicMessage: 'Sessão inválida.' });
  request.user = JSON.parse(raw);
} } });

const url = process.env.CLASSES_TEST_DATABASE_URL;
const as = (id: string) => ({ 'x-test-user': JSON.stringify({ id, emailVerified: true, role: 'teacher' }) });

test('sponsored batches accept classId only for an active class of the teacher monitor; seats expose className', { skip: !url || !canMock }, async () => {
  process.env.DATABASE_URL = url;
  const { prisma } = await import('../../../lib/prisma.js');
  const { paymentsRoutes } = await import('../http/payments.routes.js');
  const { SponsoredSeatController } = await import('../http/sponsored-seat.controller.js');
  const { CreateSponsoredSeatBatchUseCase } = await import('../application/commands/create-sponsored-seat-batch.use-case.js');
  const { PrismaSponsoredSeatBatchRepository } = await import('../infrastructure/persistence/sponsored-seat-batch.repository.js');

  const mkTeacher = async () => { const id = randomUUID(); return prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'T', email: `${id}@example.test`, username: id, area: 'x', pageSlug: id, termsAcceptedAt: new Date(), teacherPercentage: 40 } }); };
  const mkMonitor = (teacherId: string) => prisma.monitor.create({ data: { teacherId, name: 'M', status: 'PUBLISHED', priceCents: 10000 } });
  const owner = await mkTeacher(); const other = await mkTeacher();
  const monitor = await mkMonitor(owner.id); const sibling = await mkMonitor(owner.id); const foreign = await mkMonitor(other.id);
  const turma = await prisma.monitorClass.create({ data: { monitorId: monitor.id, name: 'Turma 1' } });
  const turma2 = await prisma.monitorClass.create({ data: { monitorId: monitor.id, name: 'Turma 2' } });
  const archived = await prisma.monitorClass.create({ data: { monitorId: monitor.id, name: 'Antiga', archivedAt: new Date() } });
  const siblingClass = await prisma.monitorClass.create({ data: { monitorId: sibling.id, name: 'Outro monitor' } });
  const foreignClass = await prisma.monitorClass.create({ data: { monitorId: foreign.id, name: 'De outro professor' } });

  const providerCalls: unknown[] = []; let cancels = 0;
  const provider = { createHostedCheckout: async (command: unknown) => { providerCalls.push(command); return { providerCheckoutId: `co-${randomUUID()}`, checkoutUrl: 'https://pay.example/checkout', expiresAt: new Date(Date.now() + 3_600_000) }; }, cancelHostedCheckout: async () => { cancels++; } };
  const repository = new PrismaSponsoredSeatBatchRepository();
  const controller = new SponsoredSeatController(new CreateSponsoredSeatBatchUseCase(repository, provider as never), repository as never, { cancelSubscription: async () => undefined }, 'https://app.example');
  const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(async (scoped) => paymentsRoutes(scoped, { create: async () => undefined } as never, undefined, undefined, controller), { prefix: '/api/v1' });
  const email = `aluno-${randomUUID()}@example.test`;
  const create = (user: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/v1/payments/teacher-sponsored-batches', headers: { ...as(user), 'idempotency-key': randomUUID() }, payload: { monitorId: monitor.id, interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: [email], ...payload } });
  const batchCount = () => prisma.sponsoredSeatBatch.count({ where: { teacherId: { in: [owner.id, other.id] } } });
  try {
    // owner + own active class: classId is persisted (it used to be dropped silently by the create schema)
    const created = await create(owner.userId, { classId: turma.id });
    assert.equal(created.statusCode, 201, created.body); const batchId = created.json().data.batchId as string;
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: batchId } })).classId, turma.id);
    assert.equal((await create(owner.userId, {})).statusCode, 201); // still works without a class

    // refused: other teacher's class, other monitor of the same teacher, archived class, unknown class — nothing created, provider untouched
    const before = { batches: await batchCount(), provider: providerCalls.length };
    for (const [user, classId] of [[owner.userId, foreignClass.id], [owner.userId, siblingClass.id], [owner.userId, archived.id], [owner.userId, randomUUID()], [other.userId, turma.id]] as const) {
      const response = await create(user, { classId }); assert.equal(response.statusCode, 404, `${user === owner.userId ? 'owner' : 'other'} ${classId}`);
      // another teacher is stopped one step earlier, by the monitor ownership check
      assert.equal(response.json().error?.code ?? response.json().code, user === owner.userId ? 'CLASS_NOT_AVAILABLE' : 'MONITOR_NOT_AVAILABLE');
    }
    assert.deepEqual({ batches: await batchCount(), provider: providerCalls.length }, before);
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/payments/teacher-sponsored-batches', headers: { 'idempotency-key': randomUUID() }, payload: { monitorId: monitor.id, classId: turma.id, interval: 'MONTHLY', billingType: 'CREDIT_CARD', beneficiaryEmails: [email] } })).statusCode, 401);
    assert.equal((await create(owner.userId, { classId: 'not-a-uuid' })).statusCode, 422);

    // quote follows the same rule
    const quote = (user: string, classId: string) => app.inject({ method: 'POST', url: '/api/v1/payments/teacher-sponsored-batches/quote', headers: as(user), payload: { monitorId: monitor.id, classId, interval: 'MONTHLY', beneficiaryEmails: [email] } });
    const priced = await quote(owner.userId, turma.id);
    assert.equal(priced.statusCode, 200); assert.equal((await quote(owner.userId, foreignClass.id)).statusCode, 404); assert.equal((await quote(other.userId, turma.id)).statusCode, 404);

    // editing a pending batch accepts classId (strict body used to reject it with 422); foreign class refused
    const update = (user: string, classId: string) => app.inject({ method: 'PUT', url: `/api/v1/teachers/me/sponsored-batches/${batchId}`, headers: as(user), payload: { beneficiaryEmails: [email], expectedTotalAmountCents: priced.json().data.totalAmountCents, classId } });
    const moved = await update(owner.userId, turma2.id); assert.equal(moved.statusCode, 200, moved.body);
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: batchId } })).classId, turma2.id); assert.ok(cancels >= 1);
    assert.equal((await update(owner.userId, foreignClass.id)).statusCode, 404);
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: batchId } })).classId, turma2.id);

    // seats list: unpaid batch shows its target class; paid seat uses the membership; paid without membership has none
    const listSeats = async () => (await app.inject({ method: 'GET', url: '/api/v1/teachers/me/sponsored-batches', headers: as(owner.userId) })).json().data.find((b: { id: string }) => b.id === batchId).seats as Array<{ email: string; classId: string | null; className: string | null }>;
    assert.deepEqual((await listSeats()).map((s) => [s.email, s.classId, s.className]), [[email, turma2.id, 'Turma 2']]);
    await prisma.sponsoredSeatBatch.update({ where: { id: batchId }, data: { paidAt: new Date(), status: 'ACTIVE' } });
    await prisma.sponsoredSeat.updateMany({ where: { batchId }, data: { status: 'PAID_UNCLAIMED' } });
    assert.deepEqual((await listSeats()).map((s) => [s.classId, s.className]), [[null, null]]);
    await prisma.monitorClassMember.create({ data: { monitorId: monitor.id, classId: turma.id, emailNormalized: email } });
    assert.deepEqual((await listSeats()).map((s) => [s.classId, s.className]), [[turma.id, 'Turma 1']]);
  } finally {
    await app.close();
    await prisma.sponsoredSeat.deleteMany({ where: { batch: { teacherId: { in: [owner.id, other.id] } } } }); await prisma.sponsoredSeatBatch.deleteMany({ where: { teacherId: { in: [owner.id, other.id] } } });
    await prisma.monitor.deleteMany({ where: { id: { in: [monitor.id, sibling.id, foreign.id] } } }); await prisma.teacher.deleteMany({ where: { id: { in: [owner.id, other.id] } } }); await prisma.$disconnect();
  }
});
