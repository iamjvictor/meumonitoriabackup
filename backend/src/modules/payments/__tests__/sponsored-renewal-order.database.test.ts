import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { prisma } from '../../../lib/prisma.js';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { CreateSponsoredSeatBatchUseCase } from '../application/commands/create-sponsored-seat-batch.use-case.js';
import { CreateSponsoredRenewalOrderUseCase } from '../application/commands/create-sponsored-renewal-order.use-case.js';
import { SponsoredSeatController } from '../http/sponsored-seat.controller.js';
import { MonitorClassRepository } from '../infrastructure/persistence/monitor-class.repository.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { PrismaSponsoredSeatBatchRepository } from '../infrastructure/persistence/sponsored-seat-batch.repository.js';
import { PrismaSponsoredRenewalOrderRepository } from '../infrastructure/persistence/sponsored-renewal-order.repository.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));
after(async () => { await prisma.$disconnect(); });

const DAY = 24 * 60 * 60 * 1000;
const ENV = 'SANDBOX';

async function seedTeacher(key: string) {
  const teacher = await prisma.teacher.create({ data: {
    userId: randomUUID(), fullName: 'Professor', email: `${key}@example.test`, username: key,
    area: 'Exatas', pageSlug: key, termsAcceptedAt: new Date(), status: 'active',
  } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: `Monitor ${key.slice(0, 6)}`, status: 'PUBLISHED' } });
  const course = await prisma.videoCourse.create({ data: { teacherId: teacher.id, title: `Curso ${key.slice(0, 6)}`, status: 'PUBLISHED' } });
  const classes = new MonitorClassRepository();
  const monitorClass = await classes.create(teacher.userId, monitor.id, 'Turma A');
  const courseClass = await classes.create(teacher.userId, { courseId: course.id }, 'Turma B');
  assert.ok(monitorClass && courseClass);
  return { teacher, monitor, course, monitorClass, courseClass };
}

/** Vaga já paga (ativa) de um aluno num produto, com vencimento definido. */
async function seedPaidSeat(teacherId: string, product: { monitorId?: string; courseId?: string }, email: string, endsAt: Date) {
  const id = randomUUID();
  await prisma.sponsoredSeatBatch.create({ data: {
    id, teacherId, ...product, environment: ENV, billingInterval: 'MONTHLY', billingType: 'PIX', serviceMonths: 1, status: 'ACTIVE',
    seatCount: 1, grossPriceCents: 1, platformAmountCents: 1, teacherPercentage: '50.0000', totalAmountCents: 1,
    externalReference: id, idempotencyKey: `seed-${id}`, requestFingerprint: 'seed', paidAt: new Date(endsAt.getTime() - 30 * DAY),
    currentPeriodStart: new Date(endsAt.getTime() - 30 * DAY), currentPeriodEnd: endsAt,
    seats: { create: [{ emailNormalized: email, status: 'PAID_UNCLAIMED', startsAt: new Date(endsAt.getTime() - 30 * DAY), endsAt }] },
  } });
}

function buildApp(teacherUserId: string, checkouts: Array<Record<string, unknown>>) {
  const provider = {
    async createHostedCheckout(input: Record<string, unknown>) {
      checkouts.push(input);
      return { providerCheckoutId: `chk-${randomUUID()}`, checkoutUrl: `https://pay.example.test/${checkouts.length}`, expiresAt: null };
    },
  };
  const batchRepository = new PrismaSponsoredSeatBatchRepository();
  const batches = new CreateSponsoredSeatBatchUseCase(batchRepository, provider as never);
  const renewals = new CreateSponsoredRenewalOrderUseCase(batches, new PrismaSponsoredRenewalOrderRepository(), provider as never);
  const controller = new SponsoredSeatController(batches, batchRepository, { cancelSubscription: async () => undefined } as never, 'https://app.example.test', undefined, renewals);
  const app = Fastify();
  app.setErrorHandler(createErrorHandler(() => undefined));
  app.addHook('onRequest', async (request: FastifyRequest) => { request.user = { id: teacherUserId, role: 'teacher', emailVerified: true } as never; });
  app.post('/quote', controller.renewalQuote.bind(controller));
  app.post('/renewals', controller.renewalCreate.bind(controller));
  return { app, batches };
}

async function seatEnd(teacherId: string, product: { monitorId?: string; courseId?: string }, email: string) {
  const seat = await prisma.sponsoredSeat.findFirst({
    where: { emailNormalized: email, status: { in: ['ACTIVE', 'PAID_UNCLAIMED'] }, batch: { teacherId, ...product, environment: ENV } },
    orderBy: { endsAt: 'desc' }, select: { endsAt: true },
  });
  return seat?.endsAt?.toISOString() ?? null;
}

test('renovação mista pela API: cotação por aluno, uma cobrança, webhook ativa todos os filhos de uma vez e não estende duas vezes', { skip: !canRun }, async () => {
  const key = randomUUID();
  const { teacher, monitor, course, monitorClass, courseClass } = await seedTeacher(key);
  const now = Date.now();
  const anaMonitorEnd = new Date(now + 10 * DAY);
  const anaCourseEnd = new Date(now + 40 * DAY);
  await seedPaidSeat(teacher.id, { monitorId: monitor.id }, 'ana@example.test', anaMonitorEnd);
  await seedPaidSeat(teacher.id, { courseId: course.id }, 'ana@example.test', anaCourseEnd);
  const checkouts: Array<Record<string, unknown>> = [];
  const { app } = buildApp(teacher.userId, checkouts);
  const groups = [
    { monitorId: monitor.id, classId: monitorClass.id, beneficiaryEmails: ['ana@example.test', 'bia@example.test'] },
    { courseId: course.id, classId: courseClass.id, beneficiaryEmails: ['ana@example.test', 'caio@example.test'] },
  ];
  try {
    const quoteResponse = await app.inject({ method: 'POST', url: '/quote', payload: { interval: 'ANNUAL', groups } });
    assert.equal(quoteResponse.statusCode, 200, quoteResponse.body);
    const quote = quoteResponse.json().data;
    assert.equal(quote.totalAmountCents, 2 * 28752 + 2 * 25891);
    const anaMonitor = quote.lines.find((line: { kind: string; email: string }) => line.kind === 'MONITOR' && line.email === 'ana@example.test');
    assert.equal(anaMonitor.currentEndsAt, anaMonitorEnd.toISOString());
    assert.equal(anaMonitor.amountCents, 28752);

    for (const missing of [undefined, '109286', null]) {
      const payload: Record<string, unknown> = { interval: 'ANNUAL', billingType: 'PIX', groups };
      if (missing !== undefined) payload.expectedTotalAmountCents = missing;
      const withoutTotal = await app.inject({ method: 'POST', url: '/renewals', headers: { 'idempotency-key': `no-total-${key}` }, payload });
      assert.equal(withoutTotal.statusCode, 400);
      assert.equal(withoutTotal.json().error?.code ?? withoutTotal.json().code, 'EXPECTED_TOTAL_REQUIRED');
    }
    assert.equal(await prisma.sponsoredRenewalOrder.count({ where: { idempotencyKey: `no-total-${key}` } }), 0);

    const card = await app.inject({ method: 'POST', url: '/renewals', headers: { 'idempotency-key': `card-${key}` }, payload: { interval: 'MONTHLY', billingType: 'CREDIT_CARD', groups, expectedTotalAmountCents: 11384 } });
    assert.equal(card.statusCode, 422);
    assert.equal(card.json().error?.code ?? card.json().code, 'MIXED_RECURRING_CARD_NOT_ALLOWED');

    const created = await app.inject({ method: 'POST', url: '/renewals', headers: { 'idempotency-key': `order-${key}` }, payload: { interval: 'ANNUAL', billingType: 'PIX', groups, expectedTotalAmountCents: quote.totalAmountCents } });
    assert.equal(created.statusCode, 201, created.body);
    const { orderId } = created.json().data;
    const replay = await app.inject({ method: 'POST', url: '/renewals', headers: { 'idempotency-key': `order-${key}` }, payload: { interval: 'ANNUAL', billingType: 'PIX', groups, expectedTotalAmountCents: quote.totalAmountCents } });
    assert.equal(replay.json().data.orderId, orderId);
    assert.equal(checkouts.length, 1);
    assert.equal(checkouts[0]!.amountCents, quote.totalAmountCents);

    const order = await prisma.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId }, include: { batches: { include: { seats: true } } } });
    assert.equal(order.batches.length, 2);
    assert.ok(order.batches.every((batch) => batch.status === 'PENDING' && batch.providerCheckoutId === null));

    const payments = new PaymentEventRepository();
    const paidAt = new Date(now);
    await payments.applyCheckoutEvent({ environment: ENV, eventId: `paid-${key}`, eventType: 'CHECKOUT_PAID', occurredAt: paidAt, payload: { checkout: { id: order.providerCheckoutId } } });
    const children = await prisma.sponsoredSeatBatch.findMany({ where: { renewalOrderId: orderId } });
    assert.deepEqual(children.map((child) => child.status), ['ACTIVE', 'ACTIVE']);
    assert.equal((await prisma.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId } })).status, 'ACTIVE');

    const plusYear = (date: Date) => { const result = new Date(date); result.setUTCFullYear(result.getUTCFullYear() + 1); return result.toISOString(); };
    const expected = {
      anaMonitor: plusYear(anaMonitorEnd), bia: plusYear(paidAt), anaCourse: plusYear(anaCourseEnd), caio: plusYear(paidAt),
    };
    const actual = async () => ({
      anaMonitor: await seatEnd(teacher.id, { monitorId: monitor.id }, 'ana@example.test'),
      bia: await seatEnd(teacher.id, { monitorId: monitor.id }, 'bia@example.test'),
      anaCourse: await seatEnd(teacher.id, { courseId: course.id }, 'ana@example.test'),
      caio: await seatEnd(teacher.id, { courseId: course.id }, 'caio@example.test'),
    });
    assert.deepEqual(await actual(), expected);
    assert.deepEqual(quote.lines.map((line: { newEndsAt: string }) => line.newEndsAt.slice(0, 10)).sort(), Object.values(expected).map((value) => value.slice(0, 10)).sort());

    // Webhooks repetidos (checkout e pagamento) não estendem de novo.
    await payments.applyCheckoutEvent({ environment: ENV, eventId: `paid-again-${key}`, eventType: 'CHECKOUT_PAID', occurredAt: new Date(now + DAY), payload: { checkout: { id: order.providerCheckoutId } } });
    await payments.applyPaymentEvent({ environment: ENV, eventId: `confirmed-${key}`, eventType: 'PAYMENT_CONFIRMED', occurredAt: new Date(now + DAY), payload: { payment: { id: `pay-${key}`, externalReference: order.externalReference, value: quote.totalAmountCents / 100 } } });
    assert.deepEqual(await actual(), expected);

    // Turmas: cada aluno entrou na turma do próprio produto.
    assert.equal(await prisma.monitorClassMember.count({ where: { classId: monitorClass.id } }), 2);
    assert.equal(await prisma.monitorClassMember.count({ where: { classId: courseClass.id } }), 2);

    // Lote filho não é editável pelo fluxo de lote avulso.
    const batchRepository = new PrismaSponsoredSeatBatchRepository();
    assert.equal(await batchRepository.findBatchForEditing(teacher.userId, children[0]!.id), null);
    const listed = await batchRepository.listForTeacher(teacher.userId);
    assert.equal(listed.filter((batch) => (batch as { renewalOrderId?: string }).renewalOrderId === orderId).length, 2);

    // Estorno revoga todos os alunos do pedido.
    await payments.applySubscriptionEvent({ environment: ENV, eventId: `refund-${key}`, eventType: 'PAYMENT_REFUNDED', occurredAt: new Date(now + 2 * DAY), payload: { payment: { id: `pay-${key}`, externalReference: order.externalReference } } });
    const revoked = await prisma.sponsoredSeat.findMany({ where: { batch: { renewalOrderId: orderId } }, select: { status: true } });
    assert.ok(revoked.length === 4 && revoked.every((seat) => seat.status === 'REVOKED'));
    assert.equal((await prisma.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId } })).status, 'REVOKED');
  } finally {
    await app.close();
  }
});

test('falha parcial no webhook não deixa filhos pela metade; a reentrega conclui tudo', { skip: !canRun }, async () => {
  const key = randomUUID();
  const { teacher, monitor, course, monitorClass, courseClass } = await seedTeacher(key);
  const checkouts: Array<Record<string, unknown>> = [];
  const { app } = buildApp(teacher.userId, checkouts);
  try {
    const groups = [
      { monitorId: monitor.id, classId: monitorClass.id, beneficiaryEmails: ['dani@example.test'] },
      { courseId: course.id, classId: courseClass.id, beneficiaryEmails: ['edu@example.test'] },
    ];
    const created = await app.inject({ method: 'POST', url: '/renewals', headers: { 'idempotency-key': `order-${key}` }, payload: { interval: 'MONTHLY', billingType: 'PIX', groups, expectedTotalAmountCents: 2995 + 2697 } });
    assert.equal(created.statusCode, 201, created.body);
    const { orderId } = created.json().data;
    const order = await prisma.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId } });
    // Força erro no meio da ativação: o lote que vem depois na ordem de processamento fica inválido.
    const children = await prisma.sponsoredSeatBatch.findMany({ where: { renewalOrderId: orderId }, orderBy: { id: 'asc' } });
    await prisma.sponsoredSeatBatch.update({ where: { id: children[1]!.id }, data: { serviceMonths: 0 } });

    const payments = new PaymentEventRepository();
    const payload = { payment: { id: `pay-${key}`, externalReference: order.externalReference, value: 56.92 } };
    await assert.rejects(payments.applyPaymentEvent({ environment: ENV, eventId: `confirmed-${key}`, eventType: 'PAYMENT_CONFIRMED', occurredAt: new Date(), payload }), /SERVICE_MONTHS_MUST_BE_POSITIVE/);
    const afterFailure = await prisma.sponsoredSeatBatch.findMany({ where: { renewalOrderId: orderId }, include: { seats: true } });
    assert.ok(afterFailure.every((batch) => batch.status === 'PENDING' && batch.paidAt === null));
    assert.ok(afterFailure.flatMap((batch) => batch.seats).every((seat) => seat.status === 'PENDING_PAYMENT' && seat.endsAt === null));
    const unpaid = await prisma.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId } });
    assert.equal(unpaid.paidAt, null);
    assert.equal(await prisma.monitorClassMember.count({ where: { classId: { in: [monitorClass.id, courseClass.id] } } }), 0);

    await prisma.sponsoredSeatBatch.update({ where: { id: children[1]!.id }, data: { serviceMonths: 1 } });
    await payments.applyPaymentEvent({ environment: ENV, eventId: `confirmed-retry-${key}`, eventType: 'PAYMENT_CONFIRMED', occurredAt: new Date(), payload });
    const done = await prisma.sponsoredSeatBatch.findMany({ where: { renewalOrderId: orderId }, include: { seats: true } });
    assert.ok(done.every((batch) => batch.status === 'ACTIVE' && batch.paidAt));
    assert.ok(done.flatMap((batch) => batch.seats).every((seat) => seat.status === 'PAID_UNCLAIMED' && seat.endsAt));
    assert.equal((await prisma.sponsoredRenewalOrder.findUniqueOrThrow({ where: { id: orderId } })).providerPaymentId, `pay-${key}`);
  } finally {
    await app.close();
  }
});

test('isolamento: outro professor não renova produtos que não são dele', { skip: !canRun }, async () => {
  const owner = await seedTeacher(randomUUID());
  const other = await seedTeacher(randomUUID());
  const { app } = buildApp(other.teacher.userId, []);
  try {
    const response = await app.inject({ method: 'POST', url: '/quote', payload: { interval: 'MONTHLY', groups: [
      { monitorId: owner.monitor.id, beneficiaryEmails: ['x@example.test'] },
      { courseId: other.course.id, beneficiaryEmails: ['y@example.test'] },
    ] } });
    assert.equal(response.statusCode, 404);
  } finally {
    await app.close();
  }
});
