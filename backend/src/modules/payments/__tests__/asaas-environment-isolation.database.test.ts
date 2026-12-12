import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { prisma } from '../../../lib/prisma.js';
import { AsaasWebhookIngress, WebhookEnvironmentMismatchError } from '../application/commands/accept-webhook.use-case.js';
import { ProcessPaymentWebhookUseCase } from '../application/commands/process-webhook.use-case.js';
import { SyncPaymentAccountWebhookUseCase } from '../application/commands/sync-payment-account-webhook.use-case.js';
import { PaymentAccountRepository } from '../infrastructure/persistence/payment-account.repository.js';
import { PaymentEventRepository } from '../infrastructure/persistence/payment-event.repository.js';
import { PrismaPaymentWebhookRepository } from '../infrastructure/persistence/prisma-webhook.repository.js';
import pg from 'pg';
import { createPaymentWebhooksRecoveryJob } from '../../../core/scheduled/jobs/payment-webhooks-recovery.job.js';
import { ScheduledLeaseStore } from '../../../core/scheduled/scheduled-lease.js';
import { ensureLeaseTable } from '../../../core/scheduled/__tests__/ensure-lease-table.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && process.env.DATABASE_URL === databaseUrl && databaseUrl.includes('mm_asaas_flow_test'));
const ENVS = ['SANDBOX', 'PRODUCTION'] as const;
const otherOf = (environment: string) => (environment === 'SANDBOX' ? 'PRODUCTION' : 'SANDBOX');

after(async () => { await prisma.$disconnect(); });

async function createWebhookEvent(environment: string, runId: string, overrides: Record<string, unknown> = {}) {
  return prisma.paymentWebhookEvent.create({ data: {
    environment, providerEventId: `evt_${environment}_${runId}_${randomUUID()}`, eventType: 'PAYMENT_RECEIVED',
    payload: { event: 'PAYMENT_RECEIVED' }, state: 'RECEIVED', ...overrides,
  } });
}

for (const environment of ENVS) {
  const other = otherOf(environment);

  test(`${environment}: claim, recuperação, esgotados e marcação não afetam eventos do ambiente ${other}`, { skip: !canRun }, async () => {
    const runId = randomUUID();
    const mine = new PrismaPaymentWebhookRepository(environment);
    const foreign = await createWebhookEvent(other, runId);
    const foreignExhausted = await createWebhookEvent(other, runId, { attempts: 10, state: 'FAILED' });
    const own = await createWebhookEvent(environment, runId);
    const ownExhausted = await createWebhookEvent(environment, runId, { attempts: 10, state: 'FAILED' });
    const ids = [foreign.id, foreignExhausted.id, own.id, ownExhausted.id];
    try {
      assert.equal(await mine.claim(foreign.id), null, 'claim de evento do outro ambiente é recusado');
      assert.equal((await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: foreign.id } })).state, 'RECEIVED');
      assert.equal((await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: foreign.id } })).attempts, 0);

      const recoverable = (await mine.findRecoverable(1000)).map(({ id }) => id);
      assert.ok(recoverable.includes(own.id));
      assert.ok(!recoverable.includes(foreign.id));

      await mine.markExhaustedForAttention(1000);
      assert.equal((await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: ownExhausted.id } })).state, 'DEAD_LETTER');
      assert.equal((await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: foreignExhausted.id } })).state, 'FAILED');

      await mine.markProcessed(foreign.id);
      await mine.markIgnored(foreign.id);
      await mine.markFailed(foreign.id, 'x', 1);
      await mine.markWaitingCorrelation(foreign.id, 1);
      const untouched = await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: foreign.id } });
      assert.equal(untouched.state, 'RECEIVED');
      assert.equal(untouched.processedAt, null);

      const claimed = await mine.claim(own.id);
      assert.equal(claimed?.state, 'PROCESSING');
    } finally { await prisma.paymentWebhookEvent.deleteMany({ where: { id: { in: ids } } }); }
  });

  test(`${environment}: job agendado de recuperação só enfileira eventos do próprio ambiente`, { skip: !canRun }, async () => {
    const runId = randomUUID();
    const mine = new PrismaPaymentWebhookRepository(environment);
    const foreign = await createWebhookEvent(other, runId);
    const own = await createWebhookEvent(environment, runId);
    const enqueued: string[] = [];
    const pool = new pg.Pool({ connectionString: databaseUrl });
    try {
      await ensureLeaseTable(databaseUrl);
      const job = createPaymentWebhooksRecoveryJob({
        store: new ScheduledLeaseStore(pool),
        markExhausted: (limit) => mine.markExhaustedForAttention(limit), listRecoverable: (limit) => mine.findRecoverable(limit),
        enqueue: async (id) => { enqueued.push(id); },
      });
      await job({ signal: new AbortController().signal, deadlineAt: Date.now() + 20_000, batchSize: 100 });
      assert.ok(enqueued.includes(own.id), 'evento do próprio ambiente é enfileirado');
      assert.ok(!enqueued.includes(foreign.id), 'evento do outro ambiente não é enfileirado');
    } finally { await pool.end(); await prisma.paymentWebhookEvent.deleteMany({ where: { id: { in: [foreign.id, own.id] } } }); }
  });

  test(`${environment}: tarefa conhecendo o ID de evento do outro ambiente não processa nem altera nada`, { skip: !canRun }, async () => {
    const runId = randomUUID();
    const mine = new PrismaPaymentWebhookRepository(environment);
    const foreign = await createWebhookEvent(other, runId, { providerAccountId: null });
    let accountCalls = 0; let paymentCalls = 0;
    const useCase = new ProcessPaymentWebhookUseCase(
      mine,
      { applyAccountStatusEvent: async () => { accountCalls++; return { count: 1 }; } } as never,
      { applyPaymentEvent: async () => { paymentCalls++; return { updatedRows: 1 }; } } as never,
    );
    try {
      assert.deepEqual(await useCase.execute(foreign.id), { skipped: true });
      assert.equal(accountCalls + paymentCalls, 0);
      assert.equal((await prisma.paymentWebhookEvent.findUniqueOrThrow({ where: { id: foreign.id } })).state, 'RECEIVED');
    } finally { await prisma.paymentWebhookEvent.deleteMany({ where: { id: foreign.id } }); }
  });

  test(`${environment}: webhook de conta de recebimento do ambiente ${other} é recusado sem efeito`, { skip: !canRun }, async () => {
    const runId = randomUUID();
    const providerAccountId = `acc_${other}_${runId}`;
    const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Prof', email: `iso-${runId}@example.test`, username: `iso-${runId}`, area: 'Matemática', pageSlug: `iso-${runId}`, termsAcceptedAt: new Date() } });
    await prisma.paymentAccount.create({ data: { teacherId: teacher.id, environment: other, providerAccountId, walletId: `wal_${runId}`, status: 'PENDING' } });
    const mine = new PrismaPaymentWebhookRepository(environment);
    const enqueued: string[] = [];
    const ingress = new AsaasWebhookIngress({ accessToken: 'webhook-token-' + 'x'.repeat(32), environment, inbox: mine, enqueue: async (id) => { enqueued.push(id); } });
    const providerEventId = `evt_${runId}`;
    try {
      await assert.rejects(
        ingress.accept({ token: 'webhook-token-' + 'x'.repeat(32), payload: { id: providerEventId, event: 'ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED', account: { id: providerAccountId } } }),
        WebhookEnvironmentMismatchError,
      );
      assert.equal(await prisma.paymentWebhookEvent.count({ where: { providerEventId } }), 0);
      assert.equal(await prisma.paymentOutboxEvent.count({ where: { eventId: { contains: providerEventId } } }), 0);
      assert.deepEqual(enqueued, []);

      // status aplicado direto (tarefa que conhece o providerAccountId) também não altera a conta do outro ambiente
      const accounts = new PaymentAccountRepository();
      const result = await accounts.applyAccountStatusEvent(providerAccountId, 'ACCOUNT_STATUS_GENERAL_APPROVAL_APPROVED', new Date(), { generalApproval: 'APPROVED' }, environment);
      assert.equal(result?.count ?? 0, 0);
      const account = await prisma.paymentAccount.findUniqueOrThrow({ where: { providerAccountId } });
      assert.equal(account.status, 'PENDING');
      assert.equal(account.lastEventAt, null);
    } finally {
      await prisma.paymentAccount.deleteMany({ where: { providerAccountId } });
      await prisma.teacher.delete({ where: { id: teacher.id } });
    }
  });

  test(`${environment}: sincronização de webhook de conta ignora/barra contas do ambiente ${other}`, { skip: !canRun }, async () => {
    const runId = randomUUID();
    const repository = new PaymentAccountRepository();
    const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Prof', email: `sync-${runId}@example.test`, username: `sync-${runId}`, area: 'Matemática', pageSlug: `sync-${runId}`, termsAcceptedAt: new Date() } });
    const foreignAccount = await prisma.paymentAccount.create({ data: { teacherId: teacher.id, environment: other, providerAccountId: `acc_${runId}`, walletId: `wal_${runId}`, status: 'PENDING', webhookSyncState: 'PENDING', webhookSyncNextAttemptAt: new Date(Date.now() - 1000) } });
    let providerCalls = 0;
    const useCase = new SyncPaymentAccountWebhookUseCase(
      repository,
      { decrypt: () => 'simulated-credential' } as never,
      { ensureAccountStatusWebhook: async () => { providerCalls++; return { webhookId: 'wh_sim' }; } },
    );
    try {
      assert.ok(!(await repository.findPendingWebhookSync(environment, 1000)).some(({ id }) => id === foreignAccount.id));
      assert.equal(await useCase.recoverPending(environment, 1000) >= 0, true);
      await assert.rejects(useCase.execute(foreignAccount.id, environment), /PAYMENT_ACCOUNT_NOT_FOUND_FOR_ENVIRONMENT/);
      // chamadas diretas ao repositório com o ambiente errado também não alteram a conta
      assert.equal(await repository.claimProviderWebhookSync(foreignAccount.id, environment), false);
      await repository.setProviderWebhookId(foreignAccount.id, 'wh_x', environment);
      await repository.recordProviderWebhookSyncFailure(foreignAccount.id, 'ERR', environment);
      const row = await prisma.paymentAccount.findUniqueOrThrow({ where: { id: foreignAccount.id } });
      assert.equal(row.webhookSyncState, 'PENDING');
      assert.equal(row.providerWebhookId, null);
      assert.equal(row.webhookSyncAttempts, 0);
      assert.equal(providerCalls, 0);
      // no ambiente certo continua funcionando
      assert.equal(await repository.claimProviderWebhookSync(foreignAccount.id, other), true);
    } finally {
      await prisma.paymentAccount.deleteMany({ where: { id: foreignAccount.id } });
      await prisma.teacher.delete({ where: { id: teacher.id } });
    }
  });

  test(`${environment}: evento de split sem payment.id não altera split do ambiente ${other}`, { skip: !canRun }, async () => {
    const runId = randomUUID();
    const student = await prisma.student.create({ data: { userId: randomUUID(), fullName: 'Aluno', email: `split-${runId}@example.test` } });
    const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Prof', email: `split-t-${runId}@example.test`, username: `split-${runId}`, area: 'Matemática', pageSlug: `split-${runId}`, termsAcceptedAt: new Date() } });
    const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: `M ${runId}`, status: 'PUBLISHED' } });
    const order = await prisma.paymentOrder.create({ data: { studentId: student.id, environment: other, status: 'PENDING', grossCents: 5990, externalReference: `order-${runId}`, requestFingerprint: `fp-${runId}`, items: { create: { monitorId: monitor.id, teacherId: teacher.id, descriptionSnapshot: 'm', priceCentsSnapshot: 5990, teacherPercentageSnapshot: 50 } } } });
    const subscription = await prisma.paymentSubscription.create({ data: { studentId: student.id, orderId: order.id, environment: other, status: 'PENDING', providerSubscriptionId: `sub-${runId}`, currentPeriodStart: new Date('2026-09-01'), currentPeriodEnd: new Date('2026-10-01'), items: { create: { studentId: student.id, monitorId: monitor.id, teacherId: teacher.id, priceCentsSnapshot: 5990, teacherPercentageSnapshot: 50 } } } });
    const charge = await prisma.paymentCharge.create({ data: { subscriptionId: subscription.id, environment: other, providerPaymentId: `pay_${runId}`, dueDate: new Date('2026-09-01'), servicePeriodStart: new Date('2026-09-01'), servicePeriodEnd: new Date('2026-10-01'), status: 'RECEIVED', grossCents: 5990, netCents: 5900, feeCents: 90 } });
    const providerSplitId = `split_${runId}`;
    const split = await prisma.paymentSplit.create({ data: { chargeId: charge.id, providerSplitId, role: 'TEACHER', contractedPercentage: 50, effectivePercentage: 50, expectedCents: 2950, status: 'PENDING' } });
    const events = new PaymentEventRepository();
    const payload = (withPayment: boolean) => ({ event: 'PAYMENT_SPLIT_DONE', additionalInfo: { splitId: providerSplitId }, ...(withPayment ? { payment: { id: `pay_${runId}` } } : {}) });
    try {
      for (const withPayment of [false, true]) {
        const result = await events.applySplitEvent({ environment, eventId: `evt_${runId}`, eventType: 'PAYMENT_SPLIT_DONE', payload: payload(withPayment), occurredAt: new Date() });
        assert.equal(result.updatedRows, 0);
      }
      assert.equal((await prisma.paymentSplit.findUniqueOrThrow({ where: { id: split.id } })).status, 'PENDING');
      // referência externa/ID de pagamento do outro ambiente também não casa
      for (const [type, body] of [
        ['PAYMENT_RECEIVED', { event: 'PAYMENT_RECEIVED', payment: { id: `pay_${runId}`, externalReference: `order-${runId}`, value: 59.9 } }],
        ['PAYMENT_REFUNDED', { event: 'PAYMENT_REFUNDED', payment: { id: `pay_${runId}`, subscription: `sub-${runId}`, externalReference: `order-${runId}` } }],
      ] as const) {
        const apply = type === 'PAYMENT_RECEIVED' ? events.applyPaymentEvent.bind(events) : events.applySubscriptionEvent.bind(events);
        const result = await apply({ environment, eventId: `evt_${type}_${runId}`, eventType: type, payload: body, occurredAt: new Date() });
        assert.equal(result.updatedRows, 0, type);
      }
      assert.equal((await prisma.paymentSubscription.findUniqueOrThrow({ where: { id: subscription.id } })).status, 'PENDING');
      assert.equal((await prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id } })).status, 'PENDING');
      // no ambiente certo o split é aplicado
      const own = await events.applySplitEvent({ environment: other, eventId: `evt_own_${runId}`, eventType: 'PAYMENT_SPLIT_DONE', payload: payload(false), occurredAt: new Date() });
      assert.equal(own.updatedRows, 1);
      assert.equal((await prisma.paymentSplit.findUniqueOrThrow({ where: { id: split.id } })).status, 'SETTLED');
    } finally {
      await prisma.paymentSplit.deleteMany({ where: { id: split.id } });
      await prisma.paymentCharge.deleteMany({ where: { id: charge.id } });
      await prisma.paymentSubscriptionItem.deleteMany({ where: { subscriptionId: subscription.id } });
      await prisma.paymentSubscription.deleteMany({ where: { id: subscription.id } });
      await prisma.paymentOrder.deleteMany({ where: { id: order.id } });
      await prisma.monitor.deleteMany({ where: { id: monitor.id } });
      await prisma.teacher.deleteMany({ where: { id: teacher.id } });
      await prisma.student.deleteMany({ where: { id: student.id } });
    }
  });
}

async function createCommerce(runId: string) {
  const student = await prisma.student.create({ data: { userId: randomUUID(), fullName: 'Aluno', email: `proj-${runId}@example.test` } });
  const teacher = await prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Prof', email: `proj-t-${runId}@example.test`, username: `proj-${runId}`, area: 'Matemática', pageSlug: `proj-${runId}`, termsAcceptedAt: new Date() } });
  const monitor = await prisma.monitor.create({ data: { teacherId: teacher.id, name: `M ${runId}`, status: 'PUBLISHED' } });
  return { student, teacher, monitor };
}
async function createOrderIn(environment: string, runId: string, base: Awaited<ReturnType<typeof createCommerce>>) {
  const { student, teacher, monitor } = base;
  const tag = `${environment}-${runId}`;
  const order = await prisma.paymentOrder.create({ data: { studentId: student.id, environment, status: 'PENDING', grossCents: 5990, externalReference: `order-${tag}`, requestFingerprint: `fp-${tag}`, items: { create: { monitorId: monitor.id, teacherId: teacher.id, descriptionSnapshot: 'm', priceCentsSnapshot: 5990, teacherPercentageSnapshot: 50 } } } });
  const subscription = await prisma.paymentSubscription.create({ data: { studentId: student.id, orderId: order.id, environment, status: 'PENDING', providerSubscriptionId: `sub-${tag}`, items: { create: { studentId: student.id, monitorId: monitor.id, teacherId: teacher.id, priceCentsSnapshot: 5990, teacherPercentageSnapshot: 50 } } }, include: { items: true } });
  return { order, subscription, item: subscription.items[0]!, tag };
}
async function removeCommerce(base: Awaited<ReturnType<typeof createCommerce>>, orderIds: string[]) {
  const { student, teacher, monitor } = base;
  await prisma.studentEnrollment.deleteMany({ where: { studentId: student.id } });
  await prisma.studentSubscription.deleteMany({ where: { studentId: student.id } });
  await prisma.paymentAuditEntry.deleteMany({ where: { studentId: student.id } });
  await prisma.paymentCharge.deleteMany({ where: { subscription: { orderId: { in: orderIds } } } });
  await prisma.paymentSubscriptionItem.deleteMany({ where: { subscription: { orderId: { in: orderIds } } } });
  await prisma.paymentSubscription.deleteMany({ where: { orderId: { in: orderIds } } });
  await prisma.paymentOrder.deleteMany({ where: { id: { in: orderIds } } });
  await prisma.monitor.deleteMany({ where: { id: monitor.id } });
  await prisma.teacher.deleteMany({ where: { id: teacher.id } });
  await prisma.student.deleteMany({ where: { id: student.id } });
}
const paidPayload = (paymentId: string, extra: Record<string, unknown>) => ({ event: 'PAYMENT_RECEIVED', payment: { id: paymentId, value: 59.9, netValue: 58.9, dueDate: '2026-12-10', paymentDate: '2026-12-10', ...extra } });

test('sandbox não sobrescreve projeção de produção (legado sem vínculo) nem usa o vencimento dela', { skip: !canRun }, async () => {
  const runId = randomUUID();
  const base = await createCommerce(runId);
  const sandbox = await createOrderIn('SANDBOX', runId, base);
  const production = await createOrderIn('PRODUCTION', runId, base); // a constraint de produção exige ponte no enrollment
  const prodExpiry = new Date('2027-12-31T00:00:00.000Z');
  await prisma.studentSubscription.create({ data: { studentId: base.student.id, monitorId: base.monitor.id, status: 'active', startsAt: new Date('2026-06-01'), expiresAt: prodExpiry } }); // legado sem vínculo
  await prisma.studentEnrollment.create({ data: { studentId: base.student.id, monitorId: base.monitor.id, status: 'ACTIVE', startsAt: new Date('2026-06-01'), endsAt: prodExpiry, paymentSubscriptionItemId: production.item.id } });
  try {
    const result = await new PaymentEventRepository().applyPaymentEvent({ environment: 'SANDBOX', eventId: `evt_${runId}`, eventType: 'PAYMENT_RECEIVED', payload: paidPayload(`pay_sbx_${runId}`, { externalReference: sandbox.order.externalReference }), occurredAt: new Date('2026-12-10T12:00:00.000Z') });
    assert.equal(result.updatedRows, 1);
    const subscription = await prisma.studentSubscription.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } });
    assert.equal(subscription.expiresAt?.toISOString(), prodExpiry.toISOString());
    assert.equal(subscription.paymentSubscriptionItemId, null, 'continua legado/produção');
    const enrollment = await prisma.studentEnrollment.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } });
    assert.equal(enrollment.paymentSubscriptionItemId, production.item.id);
    // o cadastro do próprio ambiente (cobrança sandbox) foi gravado normalmente
    assert.equal(await prisma.paymentCharge.count({ where: { environment: 'SANDBOX', providerPaymentId: `pay_sbx_${runId}` } }), 1);
  } finally { await removeCommerce(base, [sandbox.order.id, production.order.id]); }
});

test('produção tem prioridade sobre projeção de sandbox e ignora o vencimento dele; sandbox só estende o próprio', { skip: !canRun }, async () => {
  const runId = randomUUID();
  const base = await createCommerce(runId);
  const sandbox = await createOrderIn('SANDBOX', runId, base);
  const production = await createOrderIn('PRODUCTION', runId, base);
  const sandboxExpiry = new Date('2030-01-01T00:00:00.000Z');
  await prisma.studentSubscription.create({ data: { studentId: base.student.id, monitorId: base.monitor.id, status: 'active', startsAt: new Date('2026-06-01'), expiresAt: sandboxExpiry, paymentSubscriptionItemId: sandbox.item.id } });
  await prisma.studentEnrollment.create({ data: { studentId: base.student.id, monitorId: base.monitor.id, status: 'ACTIVE', startsAt: new Date('2026-06-01'), endsAt: sandboxExpiry, paymentSubscriptionItemId: sandbox.item.id } });
  const events = new PaymentEventRepository();
  try {
    await events.applyPaymentEvent({ environment: 'PRODUCTION', eventId: `evt_p_${runId}`, eventType: 'PAYMENT_RECEIVED', payload: paidPayload(`pay_prd_${runId}`, { externalReference: production.order.externalReference }), occurredAt: new Date('2026-12-10T12:00:00.000Z') });
    const owned = await prisma.studentSubscription.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } });
    assert.equal(owned.paymentSubscriptionItemId, production.item.id);
    assert.ok(owned.expiresAt && owned.expiresAt < new Date('2027-06-01'), 'vencimento de produção não herda o de sandbox');
    const enrollment = await prisma.studentEnrollment.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } });
    assert.equal(enrollment.paymentSubscriptionItemId, production.item.id);
    // agora um evento sandbox não toma a linha de volta
    await events.applyPaymentEvent({ environment: 'SANDBOX', eventId: `evt_s_${runId}`, eventType: 'PAYMENT_RECEIVED', payload: paidPayload(`pay_sbx2_${runId}`, { externalReference: sandbox.order.externalReference }), occurredAt: new Date('2026-12-11T12:00:00.000Z') });
    assert.equal((await prisma.studentSubscription.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } })).paymentSubscriptionItemId, production.item.id);
  } finally { await removeCommerce(base, [sandbox.order.id, production.order.id]); }
});

test('renovação criada pelo Asaas (só providerSubscriptionId, sem externalReference) correlaciona no ambiente certo e não no outro', { skip: !canRun }, async () => {
  const runId = randomUUID();
  const base = await createCommerce(runId);
  const sandbox = await createOrderIn('SANDBOX', runId, base);
  const events = new PaymentEventRepository();
  try {
    const wrongEnvironment = await events.applyPaymentEvent({ environment: 'PRODUCTION', eventId: `evt_w_${runId}`, eventType: 'PAYMENT_RECEIVED', payload: paidPayload(`pay_ren_${runId}`, { subscription: `sub-SANDBOX-${runId}` }), occurredAt: new Date('2026-12-10T12:00:00.000Z') });
    assert.equal(wrongEnvironment.updatedRows, 0);
    assert.equal(await prisma.paymentCharge.count({ where: { providerPaymentId: `pay_ren_${runId}` } }), 0);
    const renewed = await events.applyPaymentEvent({ environment: 'SANDBOX', eventId: `evt_r_${runId}`, eventType: 'PAYMENT_RECEIVED', payload: paidPayload(`pay_ren_${runId}`, { subscription: `sub-SANDBOX-${runId}` }), occurredAt: new Date('2026-12-10T12:00:00.000Z') });
    assert.equal(renewed.updatedRows, 1);
    assert.equal(await prisma.paymentCharge.count({ where: { environment: 'SANDBOX', providerPaymentId: `pay_ren_${runId}` } }), 1);
  } finally { await removeCommerce(base, [sandbox.order.id]); }
});

test('sandbox e produção concorrentes sem projeção prévia: lock por studentId+monitorId faz produção prevalecer sempre', { skip: !canRun }, async () => {
  for (let round = 0; round < 6; round++) {
    const runId = randomUUID();
    const base = await createCommerce(runId);
    const sandbox = await createOrderIn('SANDBOX', runId, base);
    const production = await createOrderIn('PRODUCTION', runId, base);
    const events = new PaymentEventRepository();
    try {
      const run = (environment: string, order: typeof sandbox, tag: string) => events.applyPaymentEvent({ environment, eventId: `evt_${tag}_${runId}`, eventType: 'PAYMENT_RECEIVED', payload: paidPayload(`pay_${tag}_${runId}`, { externalReference: order.order.externalReference }), occurredAt: new Date('2026-12-10T12:00:00.000Z') });
      await Promise.all(round % 2 ? [run('SANDBOX', sandbox, 's'), run('PRODUCTION', production, 'p')] : [run('PRODUCTION', production, 'p'), run('SANDBOX', sandbox, 's')]);
      const row = await prisma.studentSubscription.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } });
      assert.equal(row.paymentSubscriptionItemId, production.item.id, `rodada ${round}`);
      const enrollment = await prisma.studentEnrollment.findUniqueOrThrow({ where: { studentId_monitorId: { studentId: base.student.id, monitorId: base.monitor.id } } });
      assert.equal(enrollment.paymentSubscriptionItemId, production.item.id, `rodada ${round}`);
    } finally { await removeCommerce(base, [sandbox.order.id, production.order.id]); }
  }
});

test('lease dos jobs de pagamento é separado por ambiente (hmg não disputa o lock de produção)', { skip: !canRun }, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await ensureLeaseTable(databaseUrl);
    const store = new ScheduledLeaseStore(pool);
    let release!: () => void; let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const input = () => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 20_000, batchSize: 5 });
    const make = (leaseScope: string | undefined, onEnqueue: () => Promise<void>) => createPaymentWebhooksRecoveryJob({ store, leaseScope, markExhausted: async () => 0, listRecoverable: async () => [{ id: 'x' }], enqueue: onEnqueue });
    const prodRun = make('PRODUCTION', async () => { entered(); await hold; })(input());
    await inside;
    assert.deepEqual(await make('SANDBOX', async () => {})(input()), { processed: 1, skipped: 0, failed: 0 }, 'sandbox roda enquanto produção segura o lease');
    assert.deepEqual(await make('PRODUCTION', async () => {})(input()), { processed: 0, skipped: 1, failed: 0 }, 'mesmo ambiente continua exclusivo');
    release();
    assert.deepEqual(await prodRun, { processed: 1, skipped: 0, failed: 0 });
  } finally { await pool.end(); }
});

test('recuperação de criação de subconta incompleta só toca o ambiente informado', { skip: !canRun }, async () => {
  const runId = randomUUID();
  const repository = new PaymentAccountRepository();
  const teachers = await Promise.all(ENVS.map((environment) => prisma.teacher.create({ data: { userId: randomUUID(), fullName: 'Prof', email: `stale-${environment}-${runId}@example.test`, username: `stale-${environment}-${runId}`, area: 'Matemática', pageSlug: `stale-${environment}-${runId}`, termsAcceptedAt: new Date() } })));
  try {
    const old = new Date(Date.now() - 3_600_000);
    for (const [index, environment] of ENVS.entries()) {
      const operation = await prisma.paymentAccountCreationOperation.create({ data: { teacherId: teachers[index]!.id, environment, status: 'STARTED' } });
      await prisma.$executeRaw`UPDATE payment_account_creation_operations SET updated_at = ${old} WHERE id = ${operation.id}::uuid`;
    }
    await repository.markStaleSubaccountCreations(undefined, 100, 'SANDBOX');
    const byEnv = Object.fromEntries((await prisma.paymentAccountCreationOperation.findMany({ where: { teacherId: { in: teachers.map(({ id }) => id) } } })).map((row) => [row.environment, row.status]));
    assert.equal(byEnv.SANDBOX, 'RECONCILIATION_REQUIRED');
    assert.equal(byEnv.PRODUCTION, 'STARTED');
  } finally {
    await prisma.paymentAccountCreationOperation.deleteMany({ where: { teacherId: { in: teachers.map(({ id }) => id) } } });
    await prisma.teacher.deleteMany({ where: { id: { in: teachers.map(({ id }) => id) } } });
  }
});
