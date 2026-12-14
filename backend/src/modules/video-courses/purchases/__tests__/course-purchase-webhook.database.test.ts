/**
 * V5 (Postgres real, provedor MOCK, nenhuma cobrança real): checkout → webhook → matrícula, pelo mesmo ProcessPaymentWebhookUseCase do monitor.
 * Cobre curso confirmado, duplicado, cancelado, estorno, combo (monitor + curso) e combo estornado para aluno que já tinha o monitor.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadGrossPricingPolicy } from '../../../payments/gross-pricing-policy.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;
const policy = loadGrossPricingPolicy({});

async function setup(opts: { providerDelayMs?: number } = {}) {
  process.env.DATABASE_URL = url!; process.env.ASAAS_ENV = 'sandbox';
  const { prisma } = await import('../../../../lib/prisma.js');
  const { CreateCourseCheckoutUseCase } = await import('../course-checkout.use-case.js');
  const { PrismaCourseCheckoutRepository } = await import('../course-checkout.repository.js');
  const { CoursePurchaseWebhookHandler } = await import('../course-purchase.webhook.js');
  const { ProcessPaymentWebhookUseCase } = await import('../../../payments/application/commands/process-webhook.use-case.js');
  const { PrismaPaymentWebhookRepository } = await import('../../../payments/infrastructure/persistence/prisma-webhook.repository.js');
  const { PaymentEventRepository } = await import('../../../payments/infrastructure/persistence/payment-event.repository.js');
  const { PaymentCheckoutRepository } = await import('../../../payments/infrastructure/persistence/payment-checkout.repository.js');
  const { CreateCheckoutUseCase } = await import('../../../payments/application/commands/create-checkout.use-case.js');
  const id = () => randomUUID(); const run = id().slice(0, 8);
  const ids = { tUser: id(), teacher: id(), monitor: id(), course: id(), sUser: id(), student: id(), account: id() };
  const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  await x(`INSERT INTO teachers (id, status, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, 'active', $2::uuid, 'Prof', $3, $3, 'a', $3, now(), now())`, ids.teacher, ids.tUser, `p-${run}`);
  await x(`INSERT INTO payment_accounts (id, teacher_id, environment, status, general_status, wallet_id, updated_at) VALUES ($1::uuid, $2::uuid, 'SANDBOX', 'APPROVED', 'APPROVED', $3, now())`, ids.account, ids.teacher, `wallet-${run}`);
  await x(`INSERT INTO monitors (id, teacher_id, name, status, price_cents, updated_at) VALUES ($1::uuid, $2::uuid, 'Monitor T', 'PUBLISHED', 5990, now())`, ids.monitor, ids.teacher);
  await x(`INSERT INTO video_courses (id, teacher_id, monitor_id, title, status, price_cents, combo_extra_annual_cents, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'Curso T', 'PUBLISHED', 86304, 19200, now())`, ids.course, ids.teacher, ids.monitor);
  await x(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now())`, ids.student, ids.sUser, `a-${run}@exemplo.com`);
  const calls: unknown[] = [];
  const provider = { createHostedCheckout: async (cmd: any) => { calls.push(cmd); if (opts.providerDelayMs) await new Promise((r) => setTimeout(r, opts.providerDelayMs)); return { providerCheckoutId: `chk_${id().slice(0, 8)}`, checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show/x', expiresAt: null }; } };
  const checkout = new CreateCourseCheckoutUseCase(new PrismaCourseCheckoutRepository('sandbox'), provider, policy, 'sandbox');
  const buyWithKey = (kind: 'COURSE' | 'COMBO', key: string) => checkout.execute(ids.sUser, { courseId: ids.course, kind, interval: 'ANNUAL', billingType: 'PIX', idempotencyKey: key, returnBaseUrl: 'https://app' });
  const monitorCheckout = new CreateCheckoutUseCase(new PaymentCheckoutRepository('sandbox'), provider as never, 'sandbox');
  const inbox = new PrismaPaymentWebhookRepository('SANDBOX');
  const processor = new ProcessPaymentWebhookUseCase(inbox, undefined, new PaymentEventRepository(), async () => undefined, new CoursePurchaseWebhookHandler());
  let seq = 0;
  const send = async (eventType: string, payload: object, occurredAt = new Date()) => {
    const accepted = await inbox.accept({ providerEventId: `evt-${run}-${++seq}`, eventType, payload: { dateCreated: occurredAt.toISOString(), ...payload } } as never);
    return processor.execute(accepted.id);
  };
  const buy = (kind: 'COURSE' | 'COMBO', interval: 'MONTHLY' | 'ANNUAL' = 'ANNUAL') => checkout.execute(ids.sUser, { courseId: ids.course, kind, interval, billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
  const enrollment = () => prisma.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: ids.student, courseId: ids.course } } });
  const monitorAccess = () => prisma.studentSubscription.findUnique({ where: { studentId_monitorId: { studentId: ids.student, monitorId: ids.monitor } } });
  const checkoutIdOf = async (purchaseId: string) => (await prisma.videoCoursePurchase.findUniqueOrThrow({ where: { id: purchaseId } })).providerCheckoutId!;
  const cleanup = async () => {
    await x(`DELETE FROM payment_webhook_events WHERE provider_event_id LIKE $1`, `evt-${run}-%`);
    await x(`DELETE FROM payment_outbox_events WHERE event_id LIKE $1`, `payment-webhook:%evt-${run}-%`);
    await x(`DELETE FROM student_enrollments WHERE student_id = $1::uuid`, ids.student); await x(`DELETE FROM student_subscriptions WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM video_course_enrollments WHERE student_id = $1::uuid`, ids.student); await x(`DELETE FROM video_course_purchases WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM payment_charges WHERE subscription_id IN (SELECT id FROM payment_subscriptions WHERE student_id = $1::uuid)`, ids.student);
    await x(`DELETE FROM payment_splits WHERE order_item_id IN (SELECT i.id FROM payment_order_items i JOIN payment_orders o ON o.id = i.order_id WHERE o.student_id = $1::uuid)`, ids.student).catch(() => undefined);
    await x(`DELETE FROM payment_subscription_items WHERE student_id = $1::uuid`, ids.student); await x(`DELETE FROM payment_subscriptions WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM payment_checkouts WHERE order_id IN (SELECT id FROM payment_orders WHERE student_id = $1::uuid)`, ids.student);
    await x(`DELETE FROM payment_order_items WHERE order_id IN (SELECT id FROM payment_orders WHERE student_id = $1::uuid)`, ids.student); await x(`DELETE FROM payment_orders WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM payment_idempotency_keys WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM video_courses WHERE id = $1::uuid`, ids.course); await x(`DELETE FROM monitors WHERE id = $1::uuid`, ids.monitor);
    await x(`DELETE FROM students WHERE id = $1::uuid`, ids.student); await x(`DELETE FROM payment_accounts WHERE id = $1::uuid`, ids.account); await x(`DELETE FROM teachers WHERE id = $1::uuid`, ids.teacher);
    await prisma.$disconnect();
  };
  return { prisma, ids, buy, buyWithKey, send, enrollment, monitorAccess, checkoutIdOf, monitorCheckout, calls, cleanup };
}

const paid = (p: { purchaseId: string; paymentId: string; checkoutId: string; value: number }) => ({ payment: { id: p.paymentId, externalReference: p.purchaseId, checkoutSession: p.checkoutId, value: p.value / 100, netValue: p.value / 100, billingType: 'PIX' } });

test('curso: checkout pago libera matrícula; webhook duplicado e pagamento repetido não duplicam; estorno revoga', { skip }, async () => {
  const c = await setup();
  try {
    const intent = await c.buy('COURSE');
    assert.equal(intent.kind, 'COURSE'); assert.equal(await c.enrollment(), null);
    const checkoutId = await c.checkoutIdOf(intent.purchaseId);
    const r1 = await c.send('CHECKOUT_PAID', { checkout: { id: checkoutId } });
    assert.equal(r1.state, 'COURSE_PURCHASE_APPLIED');
    const e1 = await c.enrollment(); assert.equal(e1!.status, 'ACTIVE'); assert.equal(e1!.source, 'PURCHASE'); assert.equal(e1!.purchaseId, intent.purchaseId); assert.ok(e1!.endsAt!.getTime() > Date.now() + 360 * 86400_000);
    const pay = paid({ purchaseId: intent.purchaseId, paymentId: 'pay_c1', checkoutId, value: intent.amountCents });
    await c.send('PAYMENT_CONFIRMED', pay); await c.send('PAYMENT_RECEIVED', pay); await c.send('CHECKOUT_PAID', { checkout: { id: checkoutId } });
    assert.equal(await c.prisma.videoCourseEnrollment.count({ where: { studentId: c.ids.student } }), 1);
    assert.equal((await c.enrollment())!.endsAt!.getTime(), e1!.endsAt!.getTime()); // não estendeu de novo
    assert.equal((await c.monitorAccess()), null); // curso solo não libera monitor
    await c.send('PAYMENT_REFUNDED', pay);
    assert.equal((await c.enrollment())!.status, 'REVOKED');
    await c.send('PAYMENT_REFUNDED', pay); await c.send('CHECKOUT_PAID', { checkout: { id: checkoutId } });
    assert.equal((await c.enrollment())!.status, 'REVOKED'); // estornado é final
  } finally { await c.cleanup(); }
});

test('curso cancelado/expirado antes de pagar não cria matrícula', { skip }, async () => {
  const c = await setup();
  try {
    const intent = await c.buy('COURSE', 'MONTHLY'); const checkoutId = await c.checkoutIdOf(intent.purchaseId);
    assert.equal((await c.send('CHECKOUT_CANCELED', { checkout: { id: checkoutId } })).state, 'COURSE_PURCHASE_APPLIED');
    await c.send('CHECKOUT_EXPIRED', { checkout: { id: checkoutId } });
    assert.equal(await c.enrollment(), null);
    assert.equal((await c.prisma.videoCoursePurchase.findUniqueOrThrow({ where: { id: intent.purchaseId } })).status, 'CANCELLED');
  } finally { await c.cleanup(); }
});

test('combo: pago libera curso + monitor pelo fluxo do monitor; estorno revoga os dois', { skip }, async () => {
  const c = await setup();
  try {
    const intent = await c.buy('COMBO'); assert.equal(intent.kind, 'COMBO');
    const order = await c.prisma.paymentOrder.findUniqueOrThrow({ where: { id: intent.purchaseId }, include: { items: true, subscription: true } });
    assert.equal(order.grossCents, intent.amountCents); assert.equal(order.items[0]!.monitorId, c.ids.monitor); assert.equal(order.splitPolicy, 'TEACHER_ELIGIBLE');
    const checkoutId = await c.checkoutIdOf(intent.purchaseId);
    await c.send('CHECKOUT_PAID', { checkout: { id: checkoutId } });
    assert.equal((await c.enrollment())!.status, 'ACTIVE');
    const m = await c.monitorAccess(); assert.equal(m!.status, 'active'); assert.ok(m!.expiresAt!.getTime() > Date.now() + 360 * 86400_000);
    const pay = paid({ purchaseId: intent.purchaseId, paymentId: 'pay_cb1', checkoutId, value: intent.amountCents });
    await c.send('PAYMENT_CONFIRMED', pay);
    assert.equal(await c.prisma.videoCourseEnrollment.count({ where: { studentId: c.ids.student } }), 1);
    await c.send('PAYMENT_REFUNDED', pay);
    assert.equal((await c.enrollment())!.status, 'REVOKED');
    const after = await c.monitorAccess(); assert.equal(after!.status, 'cancelled'); assert.ok(after!.expiresAt!.getTime() <= Date.now() + 5000);
  } finally { await c.cleanup(); }
});

test('aluno que já tinha o monitor compra o combo e o estorna: mantém o monitor até o fim da compra original', { skip }, async () => {
  const c = await setup();
  try {
    // compra original do monitor, pelo fluxo normal do monitor
    const monitorIntent = await c.prisma.$transaction(async () => c.monitorCheckout.execute(c.ids.sUser, { monitorId: c.ids.monitor, interval: 'ANNUAL', billingType: 'PIX', idempotencyKey: randomUUID(), returnBaseUrl: 'https://app' }));
    const monitorOrderId = monitorIntent.orderId;
    const monitorCheckoutId = (await c.prisma.paymentCheckout.findFirstOrThrow({ where: { orderId: monitorOrderId } })).providerCheckoutId!;
    await c.send('CHECKOUT_PAID', { checkout: { id: monitorCheckoutId } });
    const original = await c.monitorAccess(); assert.equal(original!.status, 'active');
    const originalEnd = original!.expiresAt!;
    // combo por cima
    const combo = await c.buy('COMBO'); const comboCheckoutId = await c.checkoutIdOf(combo.purchaseId);
    await c.send('CHECKOUT_PAID', { checkout: { id: comboCheckoutId } });
    assert.equal((await c.enrollment())!.status, 'ACTIVE');
    const stacked = await c.monitorAccess(); assert.ok(stacked!.expiresAt!.getTime() > originalEnd.getTime());
    // estorno do combo
    await c.send('PAYMENT_REFUNDED', paid({ purchaseId: combo.purchaseId, paymentId: 'pay_cb2', checkoutId: comboCheckoutId, value: combo.amountCents }));
    assert.equal((await c.enrollment())!.status, 'REVOKED'); // curso some
    const kept = await c.monitorAccess();
    assert.equal(kept!.status, 'active'); // monitor continua
    assert.equal(kept!.expiresAt!.getTime(), originalEnd.getTime()); // até o fim da compra original, nem antes nem depois
  } finally { await c.cleanup(); }
});

test('B3: mesma chave em chamadas simultâneas cria UM checkout no provedor e todas recebem a mesma cobrança (curso e combo)', { skip }, async () => {
  for (const kind of ['COURSE', 'COMBO'] as const) {
    const c = await setup({ providerDelayMs: 400 });
    try {
      const key = randomUUID();
      const results = await Promise.all(Array.from({ length: 6 }, () => c.buyWithKey(kind, key)));
      assert.equal(c.calls.length, 1, `${kind}: 1 cobrança no provedor para 6 chamadas`);
      assert.equal(new Set(results.map((r) => r.purchaseId)).size, 1); assert.ok(results.every((r) => r.checkoutUrl));
      assert.equal(await c.prisma.videoCoursePurchase.count({ where: { studentId: c.ids.student } }), 1);
      if (kind === 'COMBO') assert.equal(await c.prisma.paymentOrder.count({ where: { studentId: c.ids.student } }), 1);
      assert.equal((await c.buyWithKey(kind, key)).purchaseId, results[0]!.purchaseId); assert.equal(c.calls.length, 1); // repetição depois também reusa
    } finally { await c.cleanup(); }
  }
});

test('B6: chargeback aguardando reversão revoga e RESTAURA quando o pagamento volta (curso e combo, como o monitor); chargeback definitivo não restaura', { skip }, async () => {
  for (const kind of ['COURSE', 'COMBO'] as const) {
    const c = await setup();
    try {
      const intent = await c.buy(kind); const checkoutId = await c.checkoutIdOf(intent.purchaseId);
      await c.send('CHECKOUT_PAID', { checkout: { id: checkoutId } });
      const end = (await c.enrollment())!.endsAt!;
      const pay = paid({ purchaseId: intent.purchaseId, paymentId: `pay_b6_${kind}`, checkoutId, value: intent.amountCents });
      await c.send('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', pay);
      assert.equal((await c.enrollment())!.status, 'REVOKED', `${kind}: disputa aberta revoga`);
      if (kind === 'COMBO') assert.equal((await c.monitorAccess())!.status, 'cancelled');
      await c.send('PAYMENT_RECEIVED', pay); // disputa revertida a favor da loja: o pagamento volta
      const back = (await c.enrollment())!;
      assert.equal(back.status, 'ACTIVE', `${kind}: restaurado`); assert.equal(back.revokedAt, null); assert.ok(Math.abs(back.endsAt!.getTime() - end.getTime()) < 5000, 'mesmo fim de antes');
      assert.equal(await c.prisma.videoCourseEnrollment.count({ where: { studentId: c.ids.student } }), 1);
      if (kind === 'COMBO') { const m = (await c.monitorAccess())!; assert.equal(m.status, 'active'); assert.ok(m.expiresAt!.getTime() > Date.now() + 300 * 86400_000, 'monitor também volta (fluxo do monitor)'); }
      // repetido não muda nada
      await c.send('PAYMENT_RECEIVED', pay); assert.equal((await c.enrollment())!.status, 'ACTIVE');
      // ordem normal do anual: CHECKOUT_PAID -> PAYMENT_CONFIRMED (lançamento sem acesso próprio) -> disputa -> pagamento volta
      const c2 = await setup();
      try {
        const i2 = await c2.buy(kind); const chk2 = await c2.checkoutIdOf(i2.purchaseId);
        await c2.send('CHECKOUT_PAID', { checkout: { id: chk2 } });
        const pay2 = paid({ purchaseId: i2.purchaseId, paymentId: `pay_b6o_${kind}`, checkoutId: chk2, value: i2.amountCents });
        await c2.send('PAYMENT_CONFIRMED', pay2);
        const end2 = (await c2.enrollment())!.endsAt!;
        await c2.send('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', pay2);
        assert.equal((await c2.enrollment())!.status, 'REVOKED');
        await c2.send('PAYMENT_RECEIVED', pay2);
        const r2 = (await c2.enrollment())!;
        assert.equal(r2.status, 'ACTIVE', `${kind}: restaurado também com CHECKOUT_PAID antes`); assert.ok(Math.abs(r2.endsAt!.getTime() - end2.getTime()) < 5000);
        if (kind === 'COMBO') assert.equal((await c2.monitorAccess())!.status, 'active');
        // definitivo depois não restaura
        await c2.send('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', pay2); await c2.send('PAYMENT_CHARGEBACK_REQUESTED', pay2); await c2.send('PAYMENT_RECEIVED', pay2);
        assert.equal((await c2.enrollment())!.status, 'REVOKED');
      } finally { await c2.cleanup(); }
    } finally { await c.cleanup(); }
  }
  // chargeback definitivo depois de "aguardando": fica revogado e um pagamento tardio não restaura
  const c = await setup();
  try {
    const intent = await c.buy('COURSE'); const checkoutId = await c.checkoutIdOf(intent.purchaseId);
    await c.send('CHECKOUT_PAID', { checkout: { id: checkoutId } });
    const pay = paid({ purchaseId: intent.purchaseId, paymentId: 'pay_b6_final', checkoutId, value: intent.amountCents });
    await c.send('PAYMENT_AWAITING_CHARGEBACK_REVERSAL', pay); await c.send('PAYMENT_CHARGEBACK_REQUESTED', pay); await c.send('PAYMENT_RECEIVED', pay);
    assert.equal((await c.enrollment())!.status, 'REVOKED');
  } finally { await c.cleanup(); }
});
