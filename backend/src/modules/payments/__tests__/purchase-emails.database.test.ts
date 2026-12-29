import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import pg from 'pg';
import { createEmailOutboxJob } from '../../../core/scheduled/jobs/email-outbox.job.js';
import { ScheduledLeaseStore } from '../../../core/scheduled/scheduled-lease.js';
import { prisma } from '../../../lib/prisma.js';
import { EmailOutboxCipher } from '../../email/outbox-crypto.js';
import { createEmailOutboxTaskHandler } from '../../email/email-outbox-task.js';
import { EmailOutboxProcessor, PrismaEmailOutboxStore } from '../../email/outbox.processor.js';
import { ResendEmailProvider } from '../../email/resend-email.provider.js';
import { PurchaseEmailClassifier, type SubscriptionChargesLister } from '../infrastructure/persistence/purchase-email-classifier.js';
import { EmailOutboxRepository } from '../../email/outbox.repository.js';
import { createPaymentWebhookProcessor } from '../jobs/payment-webhook.processor.js';
import { ProcessPaymentWebhookUseCase } from '../application/commands/process-webhook.use-case.js';
import { createPurchaseEmailReconciler } from '../infrastructure/persistence/purchase-email-reconciler.js';
import { PrismaPaymentWebhookRepository } from '../infrastructure/persistence/prisma-webhook.repository.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { paidPaymentEmailKey, purchaseEmailIdempotencyKey, PurchaseEmailIntents } from '../infrastructure/persistence/purchase-email-intents.js';

// Mesma proteção dos outros testes de banco: só roda contra o banco descartável dedicado.
const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));
const skip = { skip: !canRun };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const cipher = new EmailOutboxCipher(Buffer.alloc(32, 21).toString('base64'));
const outbox = new EmailOutboxRepository(cipher, undefined, 'SANDBOX');
const FROM = 'MeuMonitor <noreply@example.test>';
const purchaseEmails = new PurchaseEmailIntents({ outbox, from: FROM, frontBaseUrl: 'https://app.example.test' });
// Asaas mockado: por assinatura, a lista de cobranças ou null para simular indisponibilidade. Nunca uma chamada real.
const asaasSubscriptions = new Map<string, Array<{ id: string; dueDate: Date | null }> | null>();
const asaasCalls: string[] = [];
const listSubscriptionCharges: SubscriptionChargesLister = async (subscriptionId) => {
  asaasCalls.push(subscriptionId);
  const listed = asaasSubscriptions.get(subscriptionId);
  if (!listed) throw new Error('Asaas indisponível (mock)');
  return listed;
};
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

/** Cadastro no Asaas mockado das cobranças da assinatura do fixture, na ordem em que foram criadas. */
function asaasCharges(fixture: Fixture, payments: Array<{ id: string; dueDate: string }>) {
  if (fixture.subscription.providerSubscriptionId) asaasSubscriptions.set(fixture.subscription.providerSubscriptionId, payments.map((p) => ({ id: p.id, dueDate: new Date(p.dueDate) })));
}

async function removeFixture(fixture: Fixture) {
  const { student, teacher, monitor, order, subscription } = fixture;
  await prisma.emailOutboxMessage.deleteMany({ where: { idempotencyKey: { contains: fixture.runId } } });
  if (subscription.providerSubscriptionId) asaasSubscriptions.delete(subscription.providerSubscriptionId);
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

const classifier = new PurchaseEmailClassifier(listSubscriptionCharges, purchaseEmails);
const delivered = new Map<string, ReturnType<EmailOutboxCipher['decrypt']>>();
const provider = new ResendEmailProvider('synthetic', async (_url, options) => {
  const key = new Headers(options?.headers).get('Idempotency-Key');
  assert.ok(key);
  const payload = JSON.parse(String(options?.body));
  assert.match(payload.to[0], /@example[.]test$/);
  delivered.set(key, { ...payload, to: payload.to[0] });
  return Response.json({ id: 'mock-message' });
});
const processor = new EmailOutboxProcessor(new PrismaEmailOutboxStore('SANDBOX'), cipher, provider, { prepare: classifier.classify });
const emailWhere = (key: string) => ({ environment_idempotencyKey: { environment: 'SANDBOX', idempotencyKey: key } } as const);

async function readEmail(key: string) {
  const original = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: emailWhere(key) });
  if (original.status !== 'ACCEPTED') {
    assert.equal((await processor.process(original.id)).status, 'ACCEPTED');
  }
  const row = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: emailWhere(key) });
  const payload = delivered.get(key);
  assert.ok(payload);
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
  asaasCharges(fixture, [{ id: `pay-first-${fixture.runId}`, dueDate: '2026-09-10' }]);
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
    // Compra de monitor: o botão leva aos agentes do aluno.
    assert.match(confirmed.html, /href="https:\/\/app\.example\.test\/areadoaluno\/agentes"/);

    const sale = await readEmail(purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', `pay-first-${fixture.runId}`, 'PAID'));
    assert.equal(sale.payload.to, fixture.teacher.email);
    assert.ok(sale.html.includes(fixture.student.fullName));
    assert.ok(sale.html.includes(fixture.monitor.name));
    assert.ok(sale.html.includes('59,90'));
    assert.ok(sale.html.includes('29,25'));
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
  asaasCharges(fixture, [{ id: `pay-renew-1-${fixture.runId}`, dueDate: '2026-09-10' }, { id: `pay-renew-2-${fixture.runId}`, dueDate: '2026-10-10' }]);
  try {
    await paidEvent(fixture, `pay-renew-1-${fixture.runId}`, '2026-09-10T12:00:00.000Z');
    const second = await paidEvent(fixture, `pay-renew-2-${fixture.runId}`, '2026-10-10T12:00:00.000Z');
    assert.equal(second.accessGranted, true);
    await readEmail(paidPaymentEmailKey(`pay-renew-1-${fixture.runId}`));
    const teacher = await readEmail(purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', `pay-renew-2-${fixture.runId}`, 'PAID'));
    assert.match(teacher.payload.subject, /Renovação/);

    const renewed = await readEmail(paidPaymentEmailKey(`pay-renew-2-${fixture.runId}`));
    assert.equal(renewed.payload.to, fixture.student.email);
    assert.match(renewed.payload.subject, /Assinatura renovada/);
    assert.ok(renewed.html.includes(fixture.monitor.name));
    assert.match(renewed.html, /Próximo vencimento/);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { purpose: 'PURCHASE_CONFIRMED', idempotencyKey: { contains: fixture.runId } } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { startsWith: 'TEACHER_NEW_SALE:', contains: fixture.runId } } }), 2);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 4);
  } finally {
    await removeFixture(fixture);
  }
});

test('sequência de cobranças: 1ª CONFIRMED, renovação CONFIRMED, RECEIVED da 1ª e RECEIVED da renovação geram exatamente 1 PURCHASE_CONFIRMED e 1 RENEWED', skip, async () => {
  const fixture = await createFixture();
  const first = `pay-seq-1-${fixture.runId}`;
  const renewal = `pay-seq-2-${fixture.runId}`;
  asaasCharges(fixture, [{ id: first, dueDate: '2026-09-10' }, { id: renewal, dueDate: '2026-10-10' }]);
  asaasCalls.length = 0;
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
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 4);
    // A identidade da 1ª cobrança é consultada no Asaas uma vez e gravada na assinatura.
    assert.equal(asaasCalls.length, 1);
    assert.equal((await prisma.paymentSubscription.findUnique({ where: { id: fixture.subscription.id }, select: { firstChargePaymentId: true } }))?.firstChargePaymentId, first);
  } finally {
    await removeFixture(fixture);
  }
});

test('renovação antes da 1ª cobrança: com a lista do Asaas, gera SUBSCRIPTION_RENEWED e aviso de renovação ao professor; a 1ª chegando depois gera a compra', skip, async () => {
  const fixture = await createFixture();
  const first = `pay-late-1-${fixture.runId}`;
  const renewal = `pay-late-2-${fixture.runId}`;
  asaasCharges(fixture, [{ id: first, dueDate: '2026-09-10' }, { id: renewal, dueDate: '2026-10-10' }]);
  try {
    await paidEvent(fixture, renewal, '2026-10-10T12:00:00.000Z');
    const renewed = await readEmail(paidPaymentEmailKey(renewal));
    assert.equal(renewed.row.purpose, 'SUBSCRIPTION_RENEWED');
    assert.equal(await prisma.emailOutboxMessage.count({ where: { purpose: 'TEACHER_NEW_SALE', idempotencyKey: { contains: fixture.runId } } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 2);

    await paidEvent(fixture, first, '2026-09-10T12:00:00.000Z');
    assert.equal((await readEmail(paidPaymentEmailKey(first))).row.purpose, 'PURCHASE_CONFIRMED');
    assert.equal(await prisma.emailOutboxMessage.count({ where: { purpose: 'TEACHER_NEW_SALE', idempotencyKey: { contains: fixture.runId } } }), 2);
  } finally {
    await removeFixture(fixture);
  }
});

test('Asaas indisponível: acesso confirmado e e-mail em RETRY até classificar corretamente', skip, async () => {
  const fixture = await createFixture();
  const first = `pay-first-${fixture.runId}`;
  const renewal = `pay-renewal-${fixture.runId}`;
  const key = paidPaymentEmailKey(renewal);
  asaasCalls.length = 0;
  try {
    assert.equal((await paidEvent(fixture, renewal, '2026-10-10T12:00:00.000Z')).accessGranted, true);
    assert.equal(await prisma.studentEnrollment.count({ where: { studentId: fixture.student.id, status: 'ACTIVE' } }), 1);
    assert.equal(asaasCalls.length, 0);
    const pending = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: emailWhere(key) });
    assert.equal(pending.purpose, 'PAYMENT_SUCCESS');
    const retries: Array<{ ids: readonly string[]; attempt?: number; runAt?: Date | null }> = [];
    const handler = createEmailOutboxTaskHandler({
      process: (id) => processor.process(id),
      findSchedule: (id) => prisma.emailOutboxMessage.findUnique({ where: { id } }),
      reschedule: async (ids, _dispatch, schedule) => { retries.push({ ids, ...schedule }); return 1; },
    });
    assert.deepEqual(await handler({ outboxId: pending.id }), { outcome: 'RETRY' });
    assert.equal(retries.length, 1);
    assert.deepEqual(retries[0]?.ids, [pending.id]);
    assert.equal(retries[0]?.attempt, 1);
    assert.ok(retries[0]?.runAt && retries[0].runAt.getTime() > Date.now());
    assert.equal(delivered.has(key), false);
    assert.equal((await prisma.paymentSubscription.findUniqueOrThrow({ where: { id: fixture.subscription.id } })).firstChargePaymentId, null);

    asaasCharges(fixture, [{ id: first, dueDate: '2026-09-10' }, { id: renewal, dueDate: '2026-10-10' }]);
    await prisma.emailOutboxMessage.update({ where: { id: pending.id }, data: { nextAttemptAt: new Date(0) } });
    assert.equal((await readEmail(key)).row.purpose, 'SUBSCRIPTION_RENEWED');
  } finally {
    await removeFixture(fixture);
  }
});

test('dados inválidos da paginação deixam e-mail em RETRY e não gravam primeira cobrança', skip, async () => {
  const fixture = await createFixture();
  const paymentId = `pay-invalid-list-${fixture.runId}`;
  try {
    asaasSubscriptions.set(fixture.subscription.providerSubscriptionId!, [{ id: paymentId, dueDate: null }]);
    assert.equal((await paidEvent(fixture, paymentId, '2026-10-10T12:00:00.000Z')).accessGranted, true);
    const pending = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: emailWhere(paidPaymentEmailKey(paymentId)) });
    assert.equal((await processor.process(pending.id)).status, 'RETRY');
    assert.equal((await prisma.paymentSubscription.findUniqueOrThrow({ where: { id: fixture.subscription.id } })).firstChargePaymentId, null);
  } finally {
    await removeFixture(fixture);
  }
});

test('classificações concorrentes relêem a mesma identidade gravada na assinatura', skip, async () => {
  const fixture = await createFixture();
  const first = `pay-race-first-${fixture.runId}`;
  const other = `pay-race-other-${fixture.runId}`;
  try {
    await paidEvent(fixture, first, '2026-09-10T12:00:00.000Z');
    const rows = await prisma.emailOutboxMessage.findMany({ where: { idempotencyKey: { contains: fixture.runId } } });
    assert.equal(rows.length, 2);
    let calls = 0;
    const firstStarted = deferred();
    const bothRead = deferred();
    const otherCanReturn = deferred();
    const concurrent = new PurchaseEmailClassifier(async () => {
      const call = ++calls;
      if (call === 1) firstStarted.resolve();
      if (call === 2) bothRead.resolve();
      await bothRead.promise;
      if (call === 2) await otherCanReturn.promise;
      return [
        { id: first, dueDate: new Date(call === 1 ? '2026-09-10' : '2026-10-10') },
        { id: other, dueDate: new Date(call === 1 ? '2026-10-10' : '2026-09-10') },
      ];
    }, purchaseEmails);
    const student = rows.find((row) => row.idempotencyKey === paidPaymentEmailKey(first))!;
    const teacher = rows.find((row) => row.id !== student.id)!;
    const studentResult = concurrent.classify(cipher.decrypt(student.encryptedPayload));
    await firstStarted.promise;
    const teacherResult = concurrent.classify(cipher.decrypt(teacher.encryptedPayload));
    await studentResult.finally(() => otherCanReturn.resolve());
    assert.equal((await studentResult).purpose, 'PURCHASE_CONFIRMED');
    assert.match((await teacherResult).payload.subject, /Nova venda/);
    assert.equal((await prisma.paymentSubscription.findUniqueOrThrow({ where: { id: fixture.subscription.id } })).firstChargePaymentId, first);
  } finally {
    await removeFixture(fixture);
  }
});

test('erro SQL preserva acesso e a reconciliação recupera os dois e-mails sem duplicar', skip, async () => {
  const fixture = await createFixture();
  const paymentId = `pay-outbox-error-${fixture.runId}`;
  const occurredAt = new Date('2026-09-10T12:00:00Z');
  const payload = { payment: { id: paymentId, externalReference: fixture.externalReference, subscription: fixture.subscription.providerSubscriptionId, value: 59.9, billingType: 'PIX' } };
  const event = await prisma.paymentWebhookEvent.create({ data: {
    environment: 'SANDBOX', providerEventId: paymentId, eventType: 'PAYMENT_CONFIRMED', payload, createdAt: occurredAt,
  } });
  try {
    const intents = new PurchaseEmailIntents({
      from: FROM,
      outbox: { enqueue: async (tx, input) => {
        if (input.purpose === 'TEACHER_NEW_SALE') await tx.$queryRaw`SELECT 1 / 0`;
        return outbox.enqueue(tx, input);
      } },
    });
    const webhook = new ProcessPaymentWebhookUseCase(new PrismaPaymentWebhookRepository('SANDBOX'), undefined, new PaymentEventRepository(undefined, intents));
    assert.deepEqual(await webhook.execute(event.id), { skipped: false, state: 'PAYMENT_ACCESS_APPLIED' });
    assert.equal(await prisma.paymentCharge.count({ where: { providerPaymentId: paymentId } }), 1);
    assert.equal(await prisma.studentEnrollment.count({ where: { studentId: fixture.student.id, status: 'ACTIVE' } }), 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 0);
    assert.equal((await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: event.id } })).state, 'PAYMENT_ACCESS_APPLIED');
    const auditCount = await prisma.paymentAuditEntry.count({ where: { studentId: fixture.student.id } });
    const settings = { enabled: true, since: new Date('2026-09-09T00:00:00Z'), environment: 'SANDBOX' as const };
    const input = { now: new Date('2026-09-11T00:00:00Z'), signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 };
    const reconcile = createPurchaseEmailReconciler(settings, paymentEvents);
    for (const disabled of [{ ...settings, enabled: false }, { ...settings, since: undefined }, { ...settings, since: occurredAt }]) {
      assert.equal(await createPurchaseEmailReconciler(disabled, paymentEvents)(input), 0);
    }
    asaasCharges(fixture, [{ id: paymentId, dueDate: '2026-09-10' }]);
    const pool = new pg.Pool({ connectionString: databaseUrl });
    try {
      const job = createEmailOutboxJob({
        store: new ScheduledLeaseStore(pool),
        reconcile: (run) => reconcile({ ...run, now: input.now }),
        listPending: (take) => prisma.emailOutboxMessage.findMany({
          where: { status: 'PENDING', idempotencyKey: { contains: fixture.runId } }, select: { id: true }, take,
        }),
        process: (id) => processor.process(id),
      });
      assert.deepEqual(await job({ signal: input.signal }), { processed: 2, skipped: 0, failed: 0 });
      assert.deepEqual(await job({ signal: input.signal }), { processed: 0, skipped: 0, failed: 0 });
    } finally {
      await pool.end();
    }
    const confirmed = await readEmail(paidPaymentEmailKey(paymentId));
    assert.match(confirmed.payload.subject, /Compra confirmada/);
    assert.match((await readEmail(purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', paymentId, 'PAID'))).payload.subject, /Nova venda/);
    assert.deepEqual(await processor.process(confirmed.row.id), { claimed: false });
    assert.equal(await reconcile(input), 0);
    assert.equal(await prisma.paymentCharge.count({ where: { providerPaymentId: paymentId } }), 1);
    assert.equal(await prisma.paymentAuditEntry.count({ where: { studentId: fixture.student.id } }), auditCount);

  } finally {
    await prisma.paymentWebhookEvent.delete({ where: { id: event.id } });
    await removeFixture(fixture);
  }
});

for (const { lostIntent, transition, refundEvent } of [
  { lostIntent: true, transition: 'PAYMENT_REFUNDED', refundEvent: 'REFUNDED' },
  { lostIntent: false, transition: 'PAYMENT_REFUNDED', refundEvent: 'REFUNDED' },
  { lostIntent: false, transition: 'PAYMENT_PARTIALLY_REFUNDED', refundEvent: 'PARTIALLY_REFUNDED' },
  { lostIntent: false, transition: 'PAYMENT_CHARGEBACK_REQUESTED', refundEvent: null },
] as const) {
  const stage = lostIntent ? 'antes da reconciliação' : 'antes do envio';
  test(`${transition} ${stage} suprime os avisos de compra`, skip, async () => {
    const fixture = await createFixture();
    const paymentId = `pay-before-refund-${fixture.runId}`;
    const paidAt = new Date('2026-09-10T12:00:00Z');
    const refundedAt = new Date('2026-09-10T12:01:00Z');
    const payment = {
      id: paymentId, subscription: fixture.subscription.providerSubscriptionId, externalReference: fixture.externalReference,
      value: 59.9, ...(transition === 'PAYMENT_PARTIALLY_REFUNDED' ? { refunds: [{ status: 'DONE', value: 12.34 }] } : {}),
    };
    const events: string[] = [];
    const studentKey = paidPaymentEmailKey(paymentId);
    const teacherKey = purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', paymentId, 'PAID');
    const refundKey = refundEvent && purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', paymentId, refundEvent);
    try {
      const intents = lostIntent ? new PurchaseEmailIntents({
        from: FROM, outbox: { enqueue: async (tx, input) => {
          if (input.purpose === 'TEACHER_NEW_SALE') await tx.$queryRaw`SELECT 1 / 0`;
          return outbox.enqueue(tx, input);
        } },
      }) : purchaseEmails;
      const inbox = new PrismaPaymentWebhookRepository('SANDBOX');
      for (const [type, createdAt] of [['PAYMENT_CONFIRMED', paidAt], [transition, refundedAt]] as const) {
        const event = await prisma.paymentWebhookEvent.create({ data: {
          environment: 'SANDBOX', providerEventId: `${type}-${paymentId}`, eventType: type, payload: { payment }, createdAt,
        } });
        events.push(event.id);
        const repository = type === 'PAYMENT_CONFIRMED' ? new PaymentEventRepository(undefined, intents) : new PaymentEventRepository();
        assert.equal((await new ProcessPaymentWebhookUseCase(inbox, undefined, repository).execute(event.id)).skipped, false);
        if (type === 'PAYMENT_CONFIRMED') {
          assert.equal(await prisma.studentEnrollment.count({ where: { studentId: fixture.student.id, status: 'ACTIVE' } }), 1);
          assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { in: [studentKey, teacherKey] } } }), lostIntent ? 0 : 2);
        }
      }
      const reconcile = createPurchaseEmailReconciler({ enabled: true, since: new Date('2026-09-09T00:00:00Z'), environment: 'SANDBOX' }, paymentEvents);
      const run = { now: new Date('2026-09-11T00:00:00Z'), signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 };
      assert.equal(await reconcile(run), Number(lostIntent) + Number(Boolean(refundEvent)));
      for (const key of [studentKey, teacherKey]) {
        const existing = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: emailWhere(key) });
        if (!lostIntent) assert.equal((await processor.process(existing.id)).status, 'BLOCKED');
        const suppressed = await prisma.emailOutboxMessage.findUniqueOrThrow({ where: emailWhere(key) });
        assert.equal(suppressed.status, 'BLOCKED');
        assert.equal(suppressed.lastError, 'refunded_before_send');
        assert.equal(suppressed.encryptedPayload, '');
        assert.equal(suppressed.recipientHash, '');
        assert.equal(delivered.has(key), false);
      }
      if (refundKey) assert.match((await readEmail(refundKey)).payload.subject, /Estorno realizado/);
      else assert.equal(await prisma.emailOutboxMessage.count({ where: { purpose: 'PAYMENT_REFUNDED', idempotencyKey: { contains: fixture.runId } } }), 0);
      assert.equal(await reconcile(run), 0);
    } finally {
      await prisma.paymentWebhookEvent.deleteMany({ where: { id: { in: events } } });
      await removeFixture(fixture);
    }
  });
}

test('reconciliação limita o lote e restaura vencimento, estorno e cancelamento após o corte', skip, async () => {
  const cases = [
    { type: 'PAYMENT_OVERDUE', date: '2026-09-01T12:00:00Z', purpose: 'PAYMENT_OVERDUE', suffix: 'OVERDUE' },
    { type: 'PAYMENT_OVERDUE', date: '2026-09-10T08:00:00Z', purpose: 'PAYMENT_OVERDUE', suffix: 'OVERDUE' },
    { type: 'PAYMENT_OVERDUE', date: '2026-09-10T09:00:00Z', purpose: 'PAYMENT_OVERDUE', suffix: 'OVERDUE' },
    { type: 'PAYMENT_REFUNDED', date: '2026-09-10T10:00:00Z', purpose: 'PAYMENT_REFUNDED', suffix: 'REFUNDED' },
    { type: 'PAYMENT_PARTIALLY_REFUNDED', date: '2026-09-10T11:00:00Z', purpose: 'PAYMENT_REFUNDED', suffix: 'PARTIALLY_REFUNDED' },
    { type: 'SUBSCRIPTION_DELETED', date: '2026-09-10T12:00:00Z', purpose: 'SUBSCRIPTION_CANCELED', suffix: 'CANCELED' },
  ] as const;
  const fixtures = await Promise.all(cases.map(() => createFixture()));
  const events: string[] = [];
  const keys: string[] = [];
  const webhook = new ProcessPaymentWebhookUseCase(new PrismaPaymentWebhookRepository('SANDBOX'), undefined, new PaymentEventRepository());
  try {
    for (const [index, example] of cases.entries()) {
      const fixture = fixtures[index]!;
      const paymentId = `pay-lifecycle-${fixture.runId}`;
      const subscriptionId = fixture.subscription.providerSubscriptionId!;
      const payload = example.type === 'SUBSCRIPTION_DELETED'
        ? { subscription: { id: subscriptionId } }
        : { payment: { id: paymentId, subscription: subscriptionId, dueDate: example.date, value: 59.9, invoiceUrl: 'https://asaas.example.test/charge', refunds: [{ status: 'DONE', value: 12.34 }] } };
      const event = await prisma.paymentWebhookEvent.create({ data: {
        environment: 'SANDBOX', providerEventId: paymentId, payload, eventType: example.type, createdAt: new Date(example.date),
      } });
      events.push(event.id);
      keys.push(purchaseEmailIdempotencyKey(example.purpose, example.type === 'SUBSCRIPTION_DELETED' ? subscriptionId : paymentId, example.suffix));
      assert.deepEqual(await webhook.execute(event.id), { skipped: false, state: 'SUBSCRIPTION_STATE_APPLIED' });
    }
    const reconcile = createPurchaseEmailReconciler({ enabled: true, since: new Date('2026-08-01T00:00:00Z'), environment: 'SANDBOX' }, paymentEvents);
    const run = { now: new Date('2026-09-11T00:00:00Z'), limit: 2, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 };
    assert.equal(await reconcile(run), 2);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { in: keys } } }), 2);
    assert.equal(await reconcile(run), 2);
    assert.equal(await reconcile(run), 1);
    assert.equal(await reconcile(run), 0);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { in: keys.slice(1) } } }), 5);
    assert.equal(await prisma.emailOutboxMessage.findUnique({ where: emailWhere(keys[0]!) }), null);
    assert.match((await readEmail(keys[1]!)).html, /https:\/\/asaas[.]example[.]test\/charge/);
    assert.match((await readEmail(keys[3]!)).html, /12,34/);
    assert.match((await readEmail(keys[4]!)).html, /12,34/);
  } finally {
    await prisma.paymentWebhookEvent.deleteMany({ where: { id: { in: events } } });
    for (const fixture of fixtures) await removeFixture(fixture);
  }
});

test('e-mails desligados: pagamento confirma acesso sem consultar o Asaas ou criar outbox', skip, async () => {
  const fixture = await createFixture();
  const paymentId = `pay-disabled-${fixture.runId}`;
  asaasCalls.length = 0;
  try {
    const inbox = {
      claim: async () => ({
        id: paymentId, eventType: 'PAYMENT_CONFIRMED', environment: 'SANDBOX', attempts: 1,
        createdAt: new Date('2026-09-10T12:00:00Z'),
        payload: { payment: { id: paymentId, externalReference: fixture.externalReference, subscription: fixture.subscription.providerSubscriptionId, value: 59.9 } },
      }),
      markProcessed: async () => {},
      markFailed: async () => { assert.fail('webhook failed with e-mail disabled'); },
    };
    const { useCase } = createPaymentWebhookProcessor({ del: async () => 1 } as never, inbox as never);
    assert.equal((await useCase.execute(paymentId)).skipped, false);
    assert.equal(await prisma.studentEnrollment.count({ where: { studentId: fixture.student.id, status: 'ACTIVE' } }), 1);
    assert.equal(asaasCalls.length, 0);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 0);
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
    assert.match(confirmed.html, /href="https:\/\/app\.example\.test\/areadoaluno\/agentes"/);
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
    const partial = await readEmail(purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', refundedPayment.id, 'PARTIALLY_REFUNDED'));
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

test('estorno com valor ausente: refunds vazio ou ausente nunca vira R$ 0,00; total usa payment.value, parcial não envia', skip, async () => {
  const totalEmpty = await createFixture();
  const totalNoValue = await createFixture();
  const partialEmpty = await createFixture();
  const partialAbsent = await createFixture();
  try {
    // Total com refunds:[] e payment.value diferente do preço do item: usa o valor do pagamento.
    assert.equal((await subscriptionEvent(totalEmpty, 'PAYMENT_REFUNDED', { id: `pay-ref-empty-${totalEmpty.runId}`, value: 45, refunds: [] })).updatedRows, 1);
    const email = await readEmail(purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', `pay-ref-empty-${totalEmpty.runId}`, 'REFUNDED'));
    assert.ok(email.html.includes('45,00'));
    assert.equal(email.html.includes('59,90'), false);
    assert.equal(email.html.includes('R$ 0,00'), false);

    // Total sem refunds e sem payment.value: não envia, em vez de usar o preço do item.
    assert.equal((await subscriptionEvent(totalNoValue, 'PAYMENT_REFUNDED', { id: `pay-ref-novalue-${totalNoValue.runId}` })).updatedRows, 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: totalNoValue.runId } } }), 0);

    assert.equal((await subscriptionEvent(partialEmpty, 'PAYMENT_PARTIALLY_REFUNDED', { id: `pay-par-empty-${partialEmpty.runId}`, value: 45, refunds: [] })).updatedRows, 1);
    assert.equal((await subscriptionEvent(partialEmpty, 'PAYMENT_PARTIALLY_REFUNDED', { id: `pay-par-invalid-${partialEmpty.runId}`, value: 45, refunds: [{ value: 'x', status: 'DONE' }] }, '2026-10-07T12:00:00.000Z')).updatedRows, 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: partialEmpty.runId } } }), 0);

    assert.equal((await subscriptionEvent(partialAbsent, 'PAYMENT_PARTIALLY_REFUNDED', { id: `pay-par-absent-${partialAbsent.runId}`, value: 45 })).updatedRows, 1);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: partialAbsent.runId } } }), 0);
  } finally {
    for (const fixture of [totalEmpty, totalNoValue, partialEmpty, partialAbsent]) await removeFixture(fixture);
  }
});

test('webhook duplicado: o mesmo pagamento recebido duas vezes gera um único e-mail de cada', skip, async () => {
  const fixture = await createFixture();
  const paymentId = `pay-duplicate-${fixture.runId}`;
  asaasCharges(fixture, [{ id: paymentId, dueDate: '2026-09-10' }]);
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

test('compra parcelada: 12 confirmações geram um único e-mail para cada lado, com o valor total', skip, async () => {
  const fixture = await createFixture(50, { providerSubscriptionId: null });
  const id = (n: number) => `pay-parc-${n}-${fixture.runId}`;
  try {
    // Fora de ordem e em paralelo, como o Asaas entrega.
    const results = await Promise.all([12, 3, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => paidEvent(fixture, id(n), '2026-09-10T12:00:00.000Z', {
      installment: `ins-${fixture.runId}`, installmentNumber: n, value: 5, netValue: 4.8, billingType: 'CREDIT_CARD',
    })));
    assert.equal(results.filter((r) => r.accessGranted).length, 12);
    assert.equal(await prisma.paymentCharge.count({ where: { subscriptionId: fixture.subscription.id } }), 12);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { idempotencyKey: { contains: fixture.runId } } }), 2);

    const confirmed = await readEmail(paidPaymentEmailKey(id(1)));
    assert.ok(confirmed.html.includes('59,90'));
    const sale = await readEmail(purchaseEmailIdempotencyKey('TEACHER_NEW_SALE', id(1), 'PAID'));
    assert.ok(sale.html.includes('59,90'));
    assert.ok(sale.html.includes('28,75')); // 50% do líquido de uma parcela, proporcional ao total
  } finally {
    await removeFixture(fixture);
  }
});

test('estorno de compra parcelada: 12 avisos geram um único e-mail com o valor total e nada a reconciliar', skip, async () => {
  const fixture = await createFixture(50, { providerSubscriptionId: null });
  const inbox = new PrismaPaymentWebhookRepository('SANDBOX');
  const installment = `ins-${fixture.runId}`;
  const events: string[] = [];
  const paidAt = new Date('2026-09-10T12:00:00Z');
  const refundedAt = new Date('2026-09-10T18:00:00Z');
  try {
    for (let n = 1; n <= 12; n++) {
      await paidEvent(fixture, `pay-est-${n}-${fixture.runId}`, paidAt.toISOString(), { installment, installmentNumber: n, value: 5, netValue: 4.8 });
    }
    for (let n = 1; n <= 12; n++) {
      const payment = { id: `pay-est-${n}-${fixture.runId}`, externalReference: fixture.externalReference, installment, installmentNumber: n, value: 5 };
      events.push((await prisma.paymentWebhookEvent.create({ data: {
        environment: 'SANDBOX', providerEventId: `ref-${payment.id}`, eventType: 'PAYMENT_REFUNDED', payload: { payment }, createdAt: refundedAt,
      } })).id);
    }
    const useCase = new ProcessPaymentWebhookUseCase(inbox, undefined, paymentEvents);
    const results = await Promise.all(events.map((id) => useCase.execute(id)));
    assert.equal(results.filter((r) => r.skipped).length, 0);
    assert.equal(await prisma.emailOutboxMessage.count({ where: { purpose: 'PAYMENT_REFUNDED', idempotencyKey: { contains: fixture.runId } } }), 1);
    const refund = await readEmail(purchaseEmailIdempotencyKey('PAYMENT_REFUNDED', installment, 'REFUNDED'));
    assert.ok(refund.html.includes('59,90'));
    const reconcile = createPurchaseEmailReconciler({ enabled: true, since: new Date('2026-09-09T00:00:00Z'), environment: 'SANDBOX' }, paymentEvents);
    assert.equal(await reconcile({ now: new Date('2026-09-11T00:00:00Z'), signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 }), 0);
  } finally {
    await prisma.paymentWebhookEvent.deleteMany({ where: { id: { in: events } } });
    await removeFixture(fixture);
  }
});
