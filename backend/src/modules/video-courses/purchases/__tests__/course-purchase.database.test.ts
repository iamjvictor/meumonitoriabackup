/** V5 (Postgres real): compra confirmada cria matrícula; duplicado, cancelado, estorno e combo, tudo idempotente. Só roda com VIDEO_TEST_DATABASE_URL (banco descartável). Nenhuma cobrança real. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadGrossPricingPolicy } from '../../../payments/gross-pricing-policy.js';
import { quoteCoursePurchase } from '../course-purchase.pricing.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;
const policy = loadGrossPricingPolicy({});

async function setup() {
  process.env.DATABASE_URL = url!;
  const { prisma } = await import('../../../../lib/prisma.js');
  const svc = await import('../course-purchase.service.js');
  const grant = await import('../../enrollments/course-enrollment.service.js');
  const id = () => randomUUID(); const run = id().slice(0, 8);
  const ids = { tUser: id(), teacher: id(), course: id(), sUser: id(), student: id(), monitor: id() };
  const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  await x(`INSERT INTO teachers (id, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, $2::uuid, 'Prof', $3, $3, 'a', $3, now(), now())`, ids.teacher, ids.tUser, `p-${run}`);
  await x(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now())`, ids.student, ids.sUser, `a-${run}@exemplo.com`);
  await x(`INSERT INTO video_courses (id, teacher_id, title, status, price_cents, updated_at) VALUES ($1::uuid, $2::uuid, 'C', 'PUBLISHED', 86304, now())`, ids.course, ids.teacher);
  const quote = quoteCoursePurchase({ kind: 'COURSE', interval: 'ANNUAL', coursePriceCents: 86304, policy });
  const intent = async (kind: 'COURSE' | 'COMBO' = 'COURSE', key: string = id()) => svc.createPurchaseIntent(prisma as never, {
    id: id(), studentId: ids.student, courseId: ids.course, monitorId: kind === 'COMBO' ? ids.monitor : null, teacherId: ids.teacher, environment: 'SANDBOX',
    kind, interval: 'ANNUAL', quote, splitWalletId: 'wallet-teste', idempotencyKey: key });
  const enrollment = () => prisma.videoCourseEnrollment.findUnique({ where: { studentId_courseId: { studentId: ids.student, courseId: ids.course } } });
  const cleanup = async () => {
    await x(`DELETE FROM video_course_enrollments WHERE course_id = $1::uuid`, ids.course);
    await x(`DELETE FROM video_course_purchases WHERE course_id = $1::uuid`, ids.course);
    await x(`DELETE FROM video_courses WHERE id = $1::uuid`, ids.course);
    await x(`DELETE FROM students WHERE id = $1::uuid`, ids.student); await x(`DELETE FROM teachers WHERE id = $1::uuid`, ids.teacher);
    await prisma.$disconnect();
  };
  return { prisma, svc, grant, ids, intent, enrollment, cleanup };
}
const at = (s: string) => new Date(s);
const ev = (db: any, svc: any, purchase: any, type: string, when: string, extra: object = {}) =>
  svc.applyPurchaseEvent(db, { environment: 'SANDBOX', externalReference: purchase.externalReference, type, occurredAt: at(when), ...extra });

test('pagamento confirmado cria matrícula; duplicado não duplica; estorno revoga; reenvio é idempotente', { skip }, async () => {
  const c = await setup();
  try {
    const { purchase } = await c.intent();
    assert.equal(purchase.status, 'PENDING'); assert.equal(await c.enrollment(), null);
    assert.equal((await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T10:00:00Z', { providerPaymentId: 'pay_1' })).state, 'APPLIED');
    const e1 = await c.enrollment(); assert.equal(e1!.status, 'ACTIVE'); assert.equal(e1!.source, 'PURCHASE'); assert.equal(e1!.purchaseId, purchase.id); assert.ok(e1!.endsAt);
    assert.equal((await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T10:00:05Z')).state, 'DUPLICATE'); // webhook repetido
    assert.equal(await c.prisma.videoCourseEnrollment.count({ where: { courseId: c.ids.course } }), 1);
    assert.equal((await ev(c.prisma, c.svc, purchase, 'CANCELLED', '2026-12-13T10:01:00Z')).state, 'IGNORED_TRANSITION'); // cancelamento tardio não tira acesso pago
    assert.equal((await c.enrollment())!.status, 'ACTIVE');
    assert.equal((await ev(c.prisma, c.svc, purchase, 'REFUNDED', '2026-12-13T11:00:00Z')).state, 'APPLIED');
    const e2 = await c.enrollment(); assert.equal(e2!.status, 'REVOKED'); assert.ok(e2!.revokedAt);
    assert.equal((await ev(c.prisma, c.svc, purchase, 'REFUNDED', '2026-12-13T11:00:01Z')).state, 'DUPLICATE');
    assert.equal((await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T12:00:00Z')).state, 'IGNORED_TRANSITION'); // estornado é final
    const final = await c.prisma.videoCoursePurchase.findUniqueOrThrow({ where: { id: purchase.id } });
    assert.equal(final.status, 'REFUNDED'); assert.ok(final.paidAt && final.refundedAt); assert.equal(final.providerPaymentId, 'pay_1');
  } finally { await c.cleanup(); }
});

test('cancelado/expirado não cria matrícula; evento antigo (fora de ordem) é ignorado; pagamento depois do cancelamento libera', { skip }, async () => {
  const c = await setup();
  try {
    const { purchase } = await c.intent();
    assert.equal((await ev(c.prisma, c.svc, purchase, 'CANCELLED', '2026-12-13T10:00:00Z')).state, 'APPLIED');
    assert.equal(await c.enrollment(), null);
    assert.equal((await ev(c.prisma, c.svc, purchase, 'CANCELLED', '2026-12-13T09:00:00Z')).state, 'DUPLICATE');
    assert.equal(await c.enrollment(), null);
    assert.equal((await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T10:05:00Z', { providerPaymentId: 'pay_x' })).state, 'APPLIED'); // pagamento real vence o cancelamento do checkout
    assert.equal((await c.enrollment())!.status, 'ACTIVE');
    assert.equal((await ev(c.prisma, c.svc, { externalReference: randomUUID() }, 'PAID', '2026-12-13T10:06:00Z')).state, 'NOT_FOUND');
  } finally { await c.cleanup(); }
});

test('intenção idempotente: mesma chave devolve a mesma compra; chave reusada com outro pedido é recusada', { skip }, async () => {
  const c = await setup();
  try {
    const first = await c.intent('COURSE', 'chave-1'); const again = await c.intent('COURSE', 'chave-1');
    assert.equal(again.reused, true); assert.equal(again.purchase.id, first.purchase.id);
    await assert.rejects(() => c.intent('COMBO', 'chave-1'), /IDEMPOTENCY_KEY_REUSED/);
    assert.equal(await c.prisma.videoCoursePurchase.count({ where: { courseId: c.ids.course } }), 1);
  } finally { await c.cleanup(); }
});

test('mensal: só o pagamento libera; renova +1 mês por pagamento novo; pagamento repetido não renova; cancelar assinatura mantém até o fim; estorno antigo não revoga', { skip }, async () => {
  const c = await setup();
  try {
    const mq = quoteCoursePurchase({ kind: 'COURSE', interval: 'MONTHLY', coursePriceCents: 86304, policy });
    const { purchase } = await c.svc.createPurchaseIntent(c.prisma as never, { id: randomUUID(), studentId: c.ids.student, courseId: c.ids.course, monitorId: null, teacherId: c.ids.teacher, environment: 'SANDBOX', kind: 'COURSE', interval: 'MONTHLY', quote: mq, splitWalletId: null, idempotencyKey: randomUUID() });
    const now1 = new Date('2026-12-13T10:00:00Z'), now2 = new Date('2027-01-13T10:00:00Z'), now3 = new Date('2027-02-13T10:00:00Z');
    const pay = (id: string, when: string, now: Date, type = 'PAID') => c.svc.applyPurchaseEvent(c.prisma as never, { environment: 'SANDBOX', externalReference: purchase.externalReference, providerSubscriptionId: 'sub_1', providerPaymentId: id, type: type as never, occurredAt: new Date(when), now });
    assert.equal((await pay('', '2026-12-13T09:59:00Z', now1)).state, 'IGNORED_TRANSITION'); // CHECKOUT_PAID sem pagamento não libera mensal
    assert.equal(await c.enrollment(), null);
    assert.equal((await pay('pay_m1', '2026-12-13T10:00:00Z', now1)).state, 'APPLIED');
    assert.equal((await c.enrollment())!.endsAt!.toISOString(), '2027-01-13T10:00:00.000Z');
    assert.equal((await pay('pay_m1', '2026-12-13T10:00:05Z', now1)).state, 'DUPLICATE'); // webhook repetido não renova
    assert.equal((await c.enrollment())!.endsAt!.toISOString(), '2027-01-13T10:00:00.000Z');
    assert.equal((await pay('pay_m2', '2027-01-13T10:00:00Z', now2)).state, 'APPLIED'); // renovação estende o fim
    assert.equal((await c.enrollment())!.endsAt!.toISOString(), '2027-02-13T10:00:00.000Z');
    const ended = await c.svc.applyPurchaseEvent(c.prisma as never, { environment: 'SANDBOX', providerSubscriptionId: 'sub_1', type: 'SUBSCRIPTION_ENDED', occurredAt: new Date('2027-01-20T00:00:00Z') });
    assert.equal(ended.state, 'APPLIED'); assert.equal((await c.enrollment())!.status, 'ACTIVE'); // acesso até o fim do período pago
    assert.equal((await pay('pay_m1', '2027-02-01T00:00:00Z', now3, 'REFUNDED')).state, 'APPLIED'); // estorno do 1º mês
    assert.equal((await c.enrollment())!.status, 'ACTIVE'); // o 2º pagamento ainda sustenta
    assert.equal((await pay('pay_m2', '2027-02-02T00:00:00Z', now3, 'REFUNDED')).state, 'APPLIED'); // estorno do mais recente
    assert.equal((await c.enrollment())!.status, 'REVOKED');
  } finally { await c.cleanup(); }
});

test('anual no cartão parcelado: só o primeiro pagamento libera 12 meses; parcelas seguintes não estendem', { skip }, async () => {
  const c = await setup();
  try {
    const { purchase } = await c.intent();
    const now = new Date('2026-12-13T10:00:00Z');
    const ap = (id: string | undefined) => c.svc.applyPurchaseEvent(c.prisma as never, { environment: 'SANDBOX', externalReference: purchase.externalReference, providerPaymentId: id, type: 'PAID', occurredAt: now, now });
    assert.equal((await ap(undefined)).state, 'APPLIED'); // CHECKOUT_PAID
    const end = (await c.enrollment())!.endsAt!.toISOString(); assert.equal(end, '2027-12-13T10:00:00.000Z');
    assert.equal((await ap('inst_1')).state, 'DUPLICATE'); assert.equal((await ap('inst_2')).state, 'DUPLICATE');
    assert.equal((await c.enrollment())!.endsAt!.toISOString(), end);
  } finally { await c.cleanup(); }
});

test('estorno não revoga concessão manual do professor; reativa a matrícula revogada ao pagar', { skip }, async () => {
  const c = await setup();
  try {
    await c.grant.grantCourseEnrollment(c.prisma as never, { studentId: c.ids.student, courseId: c.ids.course, endsAt: null }); // manual, sem validade
    const { purchase } = await c.intent();
    await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T10:00:00Z');
    const manualAfterPay = await c.enrollment(); assert.equal(manualAfterPay!.status, 'ACTIVE'); assert.equal(manualAfterPay!.endsAt, null); assert.equal(manualAfterPay!.source, 'MANUAL');
    await ev(c.prisma, c.svc, purchase, 'REFUNDED', '2026-12-13T11:00:00Z');
    // a linha é única por (aluno, curso): como a compra não "tomou" a concessão manual ativa, o estorno não pode revogá-la
    assert.equal((await c.enrollment())!.status, 'ACTIVE');
  } finally { await c.cleanup(); }
});

test('combo: pagamento libera curso + monitor pela porta; estorno revoga os dois', { skip }, async () => {
  const c = await setup();
  try {
    const calls: string[] = [];
    const monitorAccess = { grant: async (_d: unknown, i: { monitorId: string }) => { calls.push(`grant:${i.monitorId}`); }, revoke: async (_d: unknown, i: { monitorId: string }) => { calls.push(`revoke:${i.monitorId}`); } };
    const { purchase } = await c.intent('COMBO');
    assert.equal(purchase.monitorId, c.ids.monitor); assert.equal(purchase.kind, 'COMBO');
    await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T10:00:00Z', { monitorAccess });
    await ev(c.prisma, c.svc, purchase, 'PAID', '2026-12-13T10:00:01Z', { monitorAccess }); // duplicado: porta não é chamada de novo
    assert.deepEqual(calls, [`grant:${c.ids.monitor}`]); assert.equal((await c.enrollment())!.status, 'ACTIVE');
    await ev(c.prisma, c.svc, purchase, 'REFUNDED', '2026-12-13T11:00:00Z', { monitorAccess });
    assert.deepEqual(calls, [`grant:${c.ids.monitor}`, `revoke:${c.ids.monitor}`]); assert.equal((await c.enrollment())!.status, 'REVOKED');
  } finally { await c.cleanup(); }
});

test('A1: manual curta + compra paga => acesso até o fim do pago; estorno devolve a manual; manual nunca encurta o pago', { skip }, async () => {
  const c = await setup();
  try {
    const manualEnd = new Date(Date.now() + 10 * 86400_000);
    await c.grant.grantCourseEnrollment(c.prisma as never, { studentId: c.ids.student, courseId: c.ids.course, endsAt: manualEnd });
    const { purchase } = await c.intent();
    await ev(c.prisma, c.svc, purchase, 'PAID', new Date().toISOString(), { providerPaymentId: 'pay_a1' });
    const paid = (await c.enrollment())!;
    assert.ok(paid.endsAt!.getTime() > Date.now() + 360 * 86400_000, 'pagou 12 meses, tem 12 meses'); assert.equal(paid.purchaseId, purchase.id); assert.equal(paid.baseSource, 'MANUAL');
    // nova concessão manual MAIS CURTA não encurta o pago
    await c.grant.grantCourseEnrollment(c.prisma as never, { studentId: c.ids.student, courseId: c.ids.course, endsAt: new Date(Date.now() + 5 * 86400_000) });
    assert.ok((await c.enrollment())!.endsAt!.getTime() > Date.now() + 360 * 86400_000);
    await ev(c.prisma, c.svc, purchase, 'REFUNDED', new Date(Date.now() + 1000).toISOString());
    const back = (await c.enrollment())!;
    assert.equal(back.status, 'ACTIVE'); assert.equal(back.source, 'MANUAL'); assert.equal(back.purchaseId, null); assert.equal(back.baseSource, null);
    assert.equal(back.endsAt!.getTime(), manualEnd.getTime()); // exatamente o acesso manual de antes
  } finally { await c.cleanup(); }
});

test('A2: manual vencida (ACTIVE com fim no passado) + compra paga => reativa a partir de agora; estorno revoga', { skip }, async () => {
  const c = await setup();
  try {
    await c.prisma.videoCourseEnrollment.create({ data: { studentId: c.ids.student, courseId: c.ids.course, status: 'ACTIVE', startsAt: new Date(Date.now() - 60 * 86400_000), endsAt: new Date(Date.now() - 86400_000), source: 'MANUAL' } });
    const { purchase } = await c.intent();
    await ev(c.prisma, c.svc, purchase, 'PAID', new Date().toISOString(), { providerPaymentId: 'pay_a2' });
    const e = (await c.enrollment())!;
    assert.equal(e.status, 'ACTIVE'); assert.equal(e.source, 'PURCHASE'); assert.ok(e.endsAt!.getTime() > Date.now() + 360 * 86400_000); assert.ok(e.startsAt.getTime() > Date.now() - 60_000);
    await ev(c.prisma, c.svc, purchase, 'REFUNDED', new Date(Date.now() + 1000).toISOString());
    assert.equal((await c.enrollment())!.status, 'REVOKED'); // vencida não volta
  } finally { await c.cleanup(); }
});
