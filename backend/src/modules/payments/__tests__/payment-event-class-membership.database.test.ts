import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { prisma } from '../../../lib/prisma.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { PrismaSponsoredSeatBatchRepository } from '../infrastructure/persistence/sponsored-seat-batch.repository.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));

after(async () => { await prisma.$disconnect(); });

async function fixture(options: { withClass: boolean; archiveClass?: boolean }) {
  const runId = randomUUID();
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Professor', email: `t-${runId}@example.test`, username: `t-${runId}`, area: 'x', pageSlug: `t-${runId}`, termsAcceptedAt: new Date() } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: `Monitor ${runId}`, status: 'PUBLISHED' } });
  const cls = options.withClass ? await prisma.monitorClass.create({ data: { monitorId: monitor.id, name: `Turma ${runId}`, archivedAt: options.archiveClass ? new Date() : null } }) : null;
  const emails = [`a-${runId}@example.test`, `b-${runId}@example.test`];
  const batch = await prisma.sponsoredSeatBatch.create({ data: {
    teacherId: teacher.id, monitorId: monitor.id, classId: cls?.id ?? null, environment: 'SANDBOX', billingInterval: 'MONTHLY', billingType: 'PIX', serviceMonths: 1,
    seatCount: 2, grossPriceCents: 10000, platformAmountCents: 5000, teacherPercentage: 50, totalAmountCents: 10000,
    externalReference: `sp-${runId}`, idempotencyKey: `k-${runId}`, requestFingerprint: `f-${runId}`,
    seats: { create: emails.map((emailNormalized) => ({ emailNormalized })) },
  } });
  const pay = (eventId = `evt-${randomUUID()}`, paymentId = `pay-${runId}`) => new PaymentEventRepository().applyPaymentEvent({
    environment: 'SANDBOX', eventId, eventType: 'PAYMENT_CONFIRMED', occurredAt: new Date('2026-12-01T12:00:00.000Z'),
    payload: { payment: { id: paymentId, externalReference: `sp-${runId}`, value: 100, paymentDate: '2026-12-01' } },
  });
  const cleanup = async () => {
    await prisma.sponsoredSeatPayment.deleteMany({ where: { batchId: batch.id } });
    await prisma.sponsoredSeat.deleteMany({ where: { batchId: batch.id } });
    await prisma.sponsoredSeatBatch.deleteMany({ where: { id: batch.id } });
    await prisma.monitorClassMember.deleteMany({ where: { monitorId: monitor.id } });
    await prisma.monitor.delete({ where: { id: monitor.id } });
    await prisma.teacher.delete({ where: { id: teacher.id } });
  };
  return { batch, monitor, cls, emails, pay, cleanup, teacher };
}

const members = (monitorId: string) => prisma.monitorClassMember.findMany({ where: { monitorId }, orderBy: { emailNormalized: 'asc' } });

test('pagamento confirmado de lote com turma ativa cria os membros uma única vez (repetido e concorrente)', { skip: !canRun }, async () => {
  const f = await fixture({ withClass: true });
  try {
    await prisma.sponsoredSeat.updateMany({ where: { batchId: f.batch.id, emailNormalized: f.emails[1]! }, data: { status: 'REVOKED' } });
    await f.pay('evt-1');
    let rows = await members(f.monitor.id);
    assert.deepEqual(rows.map((r) => r.emailNormalized), [f.emails[0]]); // assento REVOGADO não vira membro
    assert.ok(rows.every((r) => r.classId === f.cls!.id));
    await f.pay('evt-1'); // webhook repetido
    await f.pay('evt-2'); // mesmo pagamento, outro evento
    await Promise.allSettled([f.pay('evt-3'), f.pay('evt-4'), f.pay('evt-5')]); // entregas concorrentes
    rows = await members(f.monitor.id);
    assert.equal(rows.length, 1);
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: f.batch.id } })).classId, f.cls!.id);
  } finally { await f.cleanup(); }
});

test('turma arquivada antes do pagamento zera o classId do lote e não cria membros', { skip: !canRun }, async () => {
  const f = await fixture({ withClass: true, archiveClass: true });
  try {
    await f.pay();
    const batch = await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: f.batch.id } });
    assert.equal(batch.classId, null);
    assert.equal(batch.status, 'ACTIVE');
    assert.equal((await members(f.monitor.id)).length, 0);
  } finally { await f.cleanup(); }
});

test('lote sem turma segue igual e assento mostra className quando há turma', { skip: !canRun }, async () => {
  const none = await fixture({ withClass: false });
  const withClass = await fixture({ withClass: true });
  try {
    await none.pay();
    assert.equal((await members(none.monitor.id)).length, 0);
    assert.equal((await prisma.sponsoredSeatBatch.findUniqueOrThrow({ where: { id: none.batch.id } })).status, 'ACTIVE');
    await withClass.pay();
    const listing = await new PrismaSponsoredSeatBatchRepository().listForTeacher(withClass.teacher.userId);
    const seats = listing.flatMap((b: { seats: Array<{ className: string | null }> }) => b.seats);
    assert.ok(seats.length >= 2 && seats.every((seat: { className: string | null }) => seat.className === withClass.cls!.name), JSON.stringify(listing).slice(0, 400));
  } finally { await none.cleanup(); await withClass.cleanup(); }
});

test('renovação mensal começa no fim da vaga paga de cada aluno, no mesmo ambiente', { skip: !canRun }, async () => {
  const f = await fixture({ withClass: false });
  const ids: string[] = [];
  try {
    for (const [index, environment] of ['SANDBOX', 'PRODUCTION'].entries()) {
      const reference = randomUUID();
      const priorEnd = new Date(index === 0 ? '2026-12-20T00:00:00Z' : '2027-03-01T00:00:00Z');
      const prior = await prisma.sponsoredSeatBatch.create({ data: {
        teacherId: f.teacher.id, monitorId: f.monitor.id, environment, billingInterval: 'MONTHLY',
        billingType: index === 0 ? 'CREDIT_CARD' : 'PIX', serviceMonths: 1, status: 'ACTIVE',
        providerSubscriptionId: index === 0 ? reference : null,
        paidAt: new Date('2026-11-20T00:00:00Z'), currentPeriodEnd: priorEnd,
        seatCount: 1, grossPriceCents: 5990, platformAmountCents: 2995, teacherPercentage: 50, totalAmountCents: 2995,
        externalReference: reference, idempotencyKey: reference, requestFingerprint: reference,
        seats: { create: { emailNormalized: f.emails[0]!, status: 'PAID_UNCLAIMED', startsAt: new Date('2026-11-20T00:00:00Z'), endsAt: priorEnd } },
      } });
      ids.push(prior.id);
    }
    const repository = new PrismaSponsoredSeatBatchRepository();
    assert.equal(await repository.hasRecurringBeneficiaries(f.monitor.id, [f.emails[0]!], 'SANDBOX'), true);
    assert.equal(await repository.hasRecurringBeneficiaries(f.monitor.id, [f.emails[0]!], 'PRODUCTION'), false);
    await repository.markCancelAtPeriodEnd(ids[0]!);
    assert.equal(await repository.hasRecurringBeneficiaries(f.monitor.id, [f.emails[0]!], 'SANDBOX'), false);

    await f.pay();
    await f.pay();
    const seats = await prisma.sponsoredSeat.findMany({ where: { batchId: f.batch.id }, orderBy: { emailNormalized: 'asc' } });
    assert.equal(seats[0]?.startsAt?.toISOString(), '2026-12-20T00:00:00.000Z');
    assert.equal(seats[0]?.endsAt?.toISOString(), '2027-01-20T00:00:00.000Z');
    assert.equal(seats[1]?.startsAt?.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(seats[1]?.endsAt?.toISOString(), '2027-01-01T00:00:00.000Z');
  } finally {
    await prisma.sponsoredSeat.deleteMany({ where: { batchId: { in: ids } } });
    await prisma.sponsoredSeatBatch.deleteMany({ where: { id: { in: ids } } });
    await f.cleanup();
  }
});
