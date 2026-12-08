import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { prisma } from '../../../lib/prisma.js';
import { EmailOutboxCipher } from '../../email/outbox-crypto.js';
import { EmailOutboxRepository } from '../../email/outbox.repository.js';
import { ProcessPaymentWebhookUseCase } from '../application/commands/process-webhook.use-case.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { paidPaymentEmailKey, purchaseEmailIdempotencyKey, PurchaseEmailIntents } from '../infrastructure/persistence/purchase-email-intents.js';

// Mesma proteção dos outros testes de banco: só roda contra o banco descartável dedicado.
const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));
const skip = { skip: !canRun };

const cipher = new EmailOutboxCipher(Buffer.alloc(32, 21).toString('base64'));
const outbox = new EmailOutboxRepository(cipher, undefined, 'SANDBOX');
const FROM = 'MeuMonitor <noreply@example.test>';
const purchaseEmails = new PurchaseEmailIntents({ outbox, from: FROM, frontBaseUrl: 'https://app.example.test' });
const paymentEvents = new PaymentEventRepository(undefined, purchaseEmails);

after(async () => { if (canRun) await prisma.$disconnect(); });

type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function createFixture(teacherPercentage = 50, options: { providerSubscriptionId?: string | null } = {}) {
  const runId = randomUUID();
  // Dados fictícios de teste; nunca uma conta ou um e-mail de cliente real.
  const student = await prisma.student.create({ data: {
    userId: randomUUID(), fullName: 'Aluno de Teste', email: `purchase-${runId}@example.test`, cpf: '00000000191',
  } });
  const teacher = await prisma.teacher.create({ data: {
    userId: randomUUID(), fullName: 'Professora de Teste', email: `purchase-teacher-${runId}@example.test`,
    username: `purchase-${runId}`, area: 'Matemática', pageSlug: `purchase-${runId}`, termsAcceptedAt: new Date(), teacherPercentage,
  } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: `Monitor de Teste ${runId.slice(0, 8)}`, status: 'PUBLISHED' } });
  const externalReference = `order-${runId}`;
  const order = await prisma.paymentOrder.create({ data: {
    studentId: student.id, environment: 'SANDBOX', status: 'PENDING', grossCents: 5990,
    externalReference, requestFingerprint: `fingerprint-${runId}`,
    items: { create: { monitorId: monitor.id, teacherId: teacher.id, descriptionSnapshot: monitor.name, priceCentsSnapshot: 5990, teacherPercentageSnapshot: teacherPercentage } },
  }, include: { items: true } });
  const subscription = await prisma.paymentSubscription.create({ data: {
    studentId: student.id, orderId: order.id, environment: 'SANDBOX', status: 'PENDING', providerSubscriptionId: options.providerSubscriptionId === null ? null : `sub-${runId}`,
    currentPeriodStart: new Date('2026-09-01T00:00:00.000Z'), currentPeriodEnd: new Date('2026-10-01T00:00:00.000Z'),
    items: { create: { studentId: student.id, monitorId: monitor.id, teacherId: teacher.id, priceCentsSnapshot: 5990, teacherPercentageSnapshot: teacherPercentage } },
  }, include: { items: true } });
  return { runId, student, teacher, monitor, order, subscription, externalReference };
}

async function removeFixture(fixture: Fixture) {
  const { student, teacher, monitor, order, subscription } = fixture;
  await prisma.emailOutboxMessage.deleteMany({ where: { idempotencyKey: { contains: fixture.runId } } });
  await prisma.paymentAuditEntry.deleteMany({ where: { studentId: student.id } });
  await prisma.studentEnrollment.deleteMany({ where: { studentId: student.id } });
  await prisma.studentSubscription.deleteMany({ where: { studentId: student.id } });
  await prisma.paymentCharge.deleteMany({ where: { subscriptionId: subscription.id } });
  await prisma.paymentSubscriptionItem.deleteMany({ where: { subscriptionId: subscription.id } });
  await prisma.paymentSubscription.deleteMany({ where: { id: subscription.id } });
  await prisma.paymentOrder.deleteMany({ where: { id: order.id } });
  await prisma.monitor.deleteMany({ where: { id: monitor.id } });
  await prisma.teacher.deleteMany({ where: { id: teacher.id } });
  await prisma.student.deleteMany({ where: { id: student.id } });
}

async function readEmail(key: string) {
  const row = await prisma.emailOutboxMessage.findUnique({ where: { environment_idempotencyKey: { environment: 'SANDBOX', idempotencyKey: key } } });
  assert.ok(row, `e-mail esperado na outbox: ${key}`);
  const payload = cipher.decrypt(row.encryptedPayload);
  return { row, payload, html: payload.html, text: payload.text ?? '' };
}

async function paidEvent(fixture: Fixture, paymentId: string, occurredAt: string, extra: Record<string, unknown> = {}, eventType = 'PAYMENT_CONFIRMED') {
  return paymentEvents.applyPaymentEvent({
    environment: 'SANDBOX', eventId: `evt-${paymentId}-${randomUUID()}`, eventType, occurredAt: new Date(occurredAt),
    payload: { payment: {
      id: paymentId, externalReference: fixture.externalReference, subscription: fixture.subscription.providerSubscriptionId,
      value: 59.9, netValue: 58.5, billingType: 'PIX', dueDate: occurredAt, clientPaymentDate: occurredAt, ...extra,
    } },
  });
}

function subscriptionEvent(fixture: Fixture, eventType: string, payment: Record<string, unknown>, occurredAt = '2026-10-05T12:00:00.000Z') {
  return paymentEvents.applySubscriptionEvent({
    environment: 'SANDBOX', eventId: `evt-${eventType}-${fixture.runId}-${randomUUID()}`, eventType, occurredAt: new Date(occurredAt),
    payload: { payment: { externalReference: fixture.externalReference, subscription: fixture.subscription.providerSubscriptionId, ...payment } },
  });
}

test('PURCHASE_CONFIRMED e TEACHER_NEW_SALE: 1ª cobrança gera um e-mail para o aluno e um para o professor, sem e-mail nem CPF do aluno', skip, async () => {
  const fixture = await createFixture();
  try {
    const result = await paidEvent(fixture, `pay-first-${fixture.runId}`, '2026-09-10T12:00:00.000Z');
    assert.equal(result.accessGranted, true);

    const confirmed = await readEmail(paidPaymentEmailKey(`pay-first-${fixture.runId}`));
    assert.equal(confirmed.payload.to, fixture.student.email);
    assert.equal(confirmed.payload.from, FROM);
    assert.match(confirmed.payload.subject, /Compra confirmada/);
    assert.ok(confirmed.html.includes(fixture.monitor.name));
    assert.ok(confirmed.html.includes('59,90'));
    assert.ok(confirmed.html.includes('Pix'));
    // Assinatura de plano: o botão leva à área do aluno.
    assert.match(confirmed.html, /href="https:\/\/app\.example\.test\/areadoaluno"/);

    const sale = await readEmail(purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', `pay-first-${fixture.runId}`, 'PAID'));
    assert.equal(sale.payload.to, fixture.teacher.email);
    assert.ok(sale.html.includes(fixture.student.fullName));
    assert.ok(sale.html.includes(fixture.monitor.name));
    assert.ok(sale.html.includes('59,90'));
    assert.ok(sale.html.includes('29,95'));
    assert.equal(sale.html.includes(fixture.student.email), false);
    assert.equal(sale.html.includes('00000000191'), false);
    assert.equal(sale.html.includes('000.000.001-91'), false);

    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 2);
  } finally {
    await removeFixture(fixture);
  }
});

test('SUBSCRIPTION_RENEWED: a 2ª cobrança da assinatura gera só a renovação, nunca outra confirmação de compra', skip, async () => {
  const fixture = await createFixture();
  try {
    await paidEvent(fixture, `pay-renew-1-${fixture.runId}`, '2026-09-10T12:00:00.000Z');
    const second = await paidEvent(fixture, `pay-renew-2-${fixture.runId}`, '2026-10-10T12:00:00.000Z');
    assert.equal(second.accessGranted, true);

    const renewed = await readEmail(paidPaymentEmailKey(`pay-renew-2-${fixture.runId}`));
    assert.equal(renewed.payload.to, fixture.student.email);
    assert.match(renewed.payload.subject, /Assinatura renovada/);
    assert.ok(renewed.html.includes(fixture.monitor.name));
    assert.match(renewed.html, /Próximo vencimento/);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { purpose: 'PURCHASE_CONFIRMED', idempotencyKey: { contains: fixture.runId } } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'TEACHER_NEW_SALE:', contains: fixture.runId } } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 3);
  } finally {
    await removeFixture(fixture);
  }
});

test('sequência de cobranças: 1ª CONFIRMED, renovação CONFIRMED, RECEIVED da 1ª e RECEIVED da renovação geram exatamente 1 PURCHASE_CONFIRMED e 1 RENEWED', skip, async () => {
  const fixture = await createFixture();
  const first = `pay-seq-1-${fixture.runId}`;
  const renewal = `pay-seq-2-${fixture.runId}`;
  try {
    await paidEvent(fixture, first, '2026-09-10T12:00:00.000Z', { dueDate: '2026-09-10T00:00:00.000Z' });
    await paidEvent(fixture, renewal, '2026-10-10T12:00:00.000Z', { dueDate: '2026-10-10T00:00:00.000Z' });
    await paidEvent(fixture, first, '2026-09-10T14:00:00.000Z', { dueDate: '2026-09-10T00:00:00.000Z' }, 'PAYMENT_RECEIVED');
    await paidEvent(fixture, renewal, '2026-10-10T14:00:00.000Z', { dueDate: '2026-10-10T00:00:00.000Z' }, 'PAYMENT_RECEIVED');

    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'PURCHASE_CONFIRMED:', contains: fixture.runId } } }), 0);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'SUBSCRIPTION_RENEWED:', contains: fixture.runId } } }), 0);
    const confirmed = await readEmail(paidPaymentEmailKey(first));
    assert.equal(confirmed.row.purpose, 'PURCHASE_CONFIRMED');
    assert.match(confirmed.payload.subject, /Compra confirmada/);
    const renewed = await readEmail(paidPaymentEmailKey(renewal));
    assert.equal(renewed.row.purpose, 'SUBSCRIPTION_RENEWED');
    assert.match(renewed.payload.subject, /Assinatura renovada/);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'payment-success:', contains: fixture.runId } } }), 2);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 3);
  } finally {
    await removeFixture(fixture);
  }
});

test('cobrança avulsa: o botão leva à página do monitor comprado, e o professor recebe a venda mesmo com repasse zero', skip, async () => {
  const fixture = await createFixture(0, { providerSubscriptionId: null });
  const paymentId = `pay-single-${fixture.runId}`;
  try {
    const result = await paidEvent(fixture, paymentId, '2026-09-10T12:00:00.000Z', { subscription: null });
    assert.equal(result.accessGranted, true);

    const confirmed = await readEmail(paidPaymentEmailKey(paymentId));
    assert.match(confirmed.html, /href="https:\/\/app\.example\.test\/areadoaluno\/materiais"/);
    const sale = await readEmail(purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', paymentId, 'PAID'));
    assert.equal(sale.payload.to, fixture.teacher.email);
    assert.ok(sale.html.includes('59,90'));
    assert.ok(sale.html.includes('0,00'));
  } finally {
    await removeFixture(fixture);
  }
});

test('PAYMENT_OVERDUE: aluno recebe produto, valor, vencimento e o link de pagamento do Asaas', skip, async () => {
  const fixture = await createFixture();
  try {
    const result = await subscriptionEvent(fixture, 'PAYMENT_OVERDUE', { id: `pay-overdue-${fixture.runId}`, value: 59.9, dueDate: '2026-10-01T03:00:00.000Z', invoiceUrl: `https://sandbox.asaas.com/i/${fixture.runId}` });
    assert.equal(result.updatedRows, 1);
    const overdue = await readEmail(purchaseEmailIdempotencyKey('PAYMENT_OVERDUE', `pay-overdue-${fixture.runId}`, 'OVERDUE'));
    assert.equal(overdue.payload.to, fixture.student.email);
    assert.ok(overdue.html.includes(fixture.monitor.name));
    assert.ok(overdue.html.includes('59,90'));
    assert.ok(overdue.html.includes('1 de outubro de 2026'));
    assert.ok(overdue.html.includes(`href="https://sandbox.asaas.com/i/${fixture.runId}"`));
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 1);
  } finally {
    await removeFixture(fixture);
  }
});

test('SUBSCRIPTION_CANCELED: aluno recebe o plano e até quando o acesso vale; DELETE e INACTIVATED geram um só e-mail', skip, async () => {
  const fixture = await createFixture();
  try {
    assert.equal((await subscriptionEvent(fixture, 'SUBSCRIPTION_INACTIVATED', {})).updatedRows, 1);
    assert.equal((await subscriptionEvent(fixture, 'SUBSCRIPTION_DELETED', {}, '2026-10-05T13:00:00.000Z')).updatedRows, 1);
    const canceled = await readEmail(purchaseEmailIdempotencyKey('SUBSCRIPTION_CANCELED', fixture.subscription.providerSubscriptionId!, 'CANCELED'));
    assert.equal(canceled.payload.to, fixture.student.email);
    assert.match(canceled.payload.subject, /Assinatura cancelada/);
    assert.ok(canceled.html.includes(fixture.monitor.name));
    assert.ok(canceled.html.includes('até'));
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 1);
  } finally {
    await removeFixture(fixture);
  }
});

test('PAYMENT_REFUNDED total: valor estornado real, e chargeback pedido, em disputa ou aguardando reversão não geram e-mail', skip, async () => {
  const withRefunds = await createFixture();
  const withoutRefunds = await createFixture();
  try {
    const refundedPayment = { id: `pay-refund-${withRefunds.runId}`, value: 59.9, refunds: [{ value: 10, status: 'DONE' }, { value: 49.9, status: 'DONE' }, { value: 5, status: 'PENDING' }] };
    assert.equal((await subscriptionEvent(withRefunds, 'PAYMENT_PARTIALLY_REFUNDED', { ...refundedPayment, refunds: [refundedPayment.refunds[0]] })).updatedRows, 1);
    const partial = await readEmail(purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', refundedPayment.id, 'PARTIALLY_REFUNDED:1'));
    assert.ok(partial.html.includes('10,00'));
    assert.equal(partial.html.includes('59,90'), false);
    assert.ok(partial.html.includes('acesso ao produto permanece ativo'));

    assert.equal((await subscriptionEvent(withRefunds, 'PAYMENT_REFUNDED', refundedPayment, '2026-10-06T12:00:00.000Z')).updatedRows, 1);
    const refunded = await readEmail(purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', refundedPayment.id, 'REFUNDED'));
    assert.equal(refunded.payload.to, withRefunds.student.email);
    assert.match(refunded.payload.subject, /Estorno realizado/);
    assert.equal(refunded.html.includes('59,90'), true);
    assert.equal(refunded.html.includes('64,90'), false);
    assert.ok(refunded.html.includes('acesso ao produto foi encerrado'));
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: withRefunds.runId } } }), 2);

    const chargebackId = `pay-chargeback-${withoutRefunds.runId}`;
    for (const [index, eventType] of ['PAYMENT_CHARGEBACK_REQUESTED', 'PAYMENT_CHARGEBACK_DISPUTE', 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL'].entries()) {
      assert.equal((await subscriptionEvent(withoutRefunds, eventType, { id: chargebackId }, `2026-10-0${6 + index}T12:00:00.000Z`)).updatedRows, 1);
    }
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: withoutRefunds.runId } } }), 0);
  } finally {
    await removeFixture(withRefunds);
    await removeFixture(withoutRefunds);
  }
});

test('PAYMENT_PARTIALLY_REFUNDED sem o valor estornado no webhook não gera e-mail com o valor total', skip, async () => {
  const fixture = await createFixture();
  try {
    assert.equal((await subscriptionEvent(fixture, 'PAYMENT_PARTIALLY_REFUNDED', { id: `pay-partial-novalue-${fixture.runId}`, value: 59.9 })).updatedRows, 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 0);
  } finally {
    await removeFixture(fixture);
  }
});

test('webhook duplicado: o mesmo pagamento recebido duas vezes gera um único e-mail de cada', skip, async () => {
  const fixture = await createFixture();
  const paymentId = `pay-duplicate-${fixture.runId}`;
  const payload = { payment: { id: paymentId, externalReference: fixture.externalReference, subscription: fixture.subscription.providerSubscriptionId, value: 59.9, netValue: 58.5, billingType: 'PIX', clientPaymentDate: '2026-09-10T12:00:00.000Z' } };
  try {
    // Camada do use case: a 2ª entrega não consegue reivindicar o evento e é ignorada.
    let claims = 0;
    const inbox = {
      claim: async () => { claims += 1; return claims === 1 ? { id: `evt-duplicate-${fixture.runId}`, eventType: 'PAYMENT_CONFIRMED', environment: 'SANDBOX', attempts: 0, payload, createdAt: new Date('2026-09-10T12:00:00.000Z') } : null; },
      markProcessed: async () => {},
      markWaitingCorrelation: async () => {},
      markFailed: async () => {},
    };
    const useCase = new ProcessPaymentWebhookUseCase(inbox as never, undefined, new PaymentEventRepository(undefined, purchaseEmails));
    assert.equal((await useCase.execute(`evt-duplicate-${fixture.runId}`)).skipped, false);
    assert.deepEqual(await useCase.execute(`evt-duplicate-${fixture.runId}`), { skipped: true });

    // Camada do repositório: dois eventos distintos para a mesma cobrança batem na mesma chave.
    await paidEvent(fixture, paymentId, '2026-09-10T12:05:00.000Z');

    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'payment-success:', contains: fixture.runId } } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'TEACHER_NEW_SALE:', contains: fixture.runId } } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 2);
  } finally {
    await removeFixture(fixture);
  }
});

test('turma patrocinada não recebe e-mail de compra: continua só com os e-mails próprios', skip, async () => {
  const fixture = await createFixture();
  const batchId = randomUUID();
  try {
    await prisma.sponsoredSeatBatch.create({ data: {
      id: batchId, teacherId: fixture.teacher.id, monitorId: fixture.monitor.id, environment: 'SANDBOX', billingInterval: 'ANNUAL', billingType: 'PIX', serviceMonths: 12,
      status: 'PENDING', seatCount: 1, grossPriceCents: 10000, platformAmountCents: 5000, teacherPercentage: 50, totalAmountCents: 5000,
      externalReference: `sponsored-${fixture.runId}`, idempotencyKey: `sponsored-${fixture.runId}`, requestFingerprint: `sponsored-${fixture.runId}`, paidAt: null,
    } });
    const result = await paymentEvents.applyPaymentEvent({
      environment: 'SANDBOX', eventId: `evt-sponsored-${fixture.runId}`, eventType: 'PAYMENT_CONFIRMED', occurredAt: new Date('2026-09-10T12:00:00.000Z'),
      payload: { payment: { id: `pay-sponsored-${fixture.runId}`, externalReference: `sponsored-${fixture.runId}`, value: 50, billingType: 'PIX', clientPaymentDate: '2026-09-10T12:00:00.000Z' } },
    });
    assert.equal(result.state, 'SPONSORED_SEAT_PAYMENT_APPLIED');
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 0);
  } finally {
    await prisma.sponsoredSeatPayment.deleteMany({ where: { batchId } });
    await prisma.sponsoredSeatBatch.deleteMany({ where: { id: batchId } });
    await removeFixture(fixture);
  }
});
