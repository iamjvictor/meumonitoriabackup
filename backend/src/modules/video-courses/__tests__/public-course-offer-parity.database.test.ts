/**
 * Paridade vitrine = checkout em Postgres real (provedor MOCK, nenhuma cobrança real).
 * 4 casos (curso/combo × mensal/anual) + B1 (combo sem cotação válida: purchasable=false e o checkout recusa) + B4 (combo sem acréscimo: some da vitrine e o checkout recusa).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadGrossPricingPolicy } from '../../payments/gross-pricing-policy.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;
const policy = loadGrossPricingPolicy({});

async function setup(opts: { priceCents?: number; extra?: number | null; monitorTeacherPct?: number } = {}) {
  process.env.DATABASE_URL = url!; process.env.ASAAS_ENV = 'sandbox';
  const { prisma } = await import('../../../lib/prisma.js');
  const { TeacherRepository } = await import('../../../repositories/teacher.repository.js');
  const { CreateCourseCheckoutUseCase } = await import('../purchases/course-checkout.use-case.js');
  const { PrismaCourseCheckoutRepository } = await import('../purchases/course-checkout.repository.js');
  const { buildPublicCourseItem } = await import('../public-course-catalog.js');
  const id = () => randomUUID(); const run = id().slice(0, 8);
  const ids = { tUser: id(), teacher: id(), monitor: id(), course: id(), sUser: id(), student: id(), account: id() };
  const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  await x(`INSERT INTO teachers (id, status, user_id, full_name, email, username, area, page_slug, teacher_percentage, terms_accepted_at, updated_at) VALUES ($1::uuid, 'active', $2::uuid, 'Prof', $3, $3, 'a', $3, $4, now(), now())`, ids.teacher, ids.tUser, `p-${run}`, opts.monitorTeacherPct ?? 50);
  await x(`INSERT INTO payment_accounts (id, teacher_id, environment, status, general_status, wallet_id, updated_at) VALUES ($1::uuid, $2::uuid, 'SANDBOX', 'APPROVED', 'APPROVED', $3, now())`, ids.account, ids.teacher, `wallet-${run}`);
  await x(`INSERT INTO monitors (id, teacher_id, name, status, price_cents, updated_at) VALUES ($1::uuid, $2::uuid, 'Monitor T', 'PUBLISHED', 5990, now())`, ids.monitor, ids.teacher);
  await x(`INSERT INTO video_courses (id, teacher_id, monitor_id, title, status, price_cents, combo_extra_annual_cents, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'Curso T', 'PUBLISHED', $4, $5, now())`, ids.course, ids.teacher, ids.monitor, opts.priceCents ?? 86304, opts.extra === undefined ? 19200 : opts.extra);
  await x(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now())`, ids.student, ids.sUser, `a-${run}@exemplo.com`);
  const sent: Array<{ amountCents: number }> = [];
  const provider = { createHostedCheckout: async (cmd: { amountCents: number }) => { sent.push(cmd); return { providerCheckoutId: `chk_${id().slice(0, 8)}`, checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show/x', expiresAt: null }; } };
  const checkout = new CreateCourseCheckoutUseCase(new PrismaCourseCheckoutRepository('sandbox'), provider as never, policy, 'sandbox');
  const buy = (kind: 'COURSE' | 'COMBO', interval: 'MONTHLY' | 'ANNUAL') => checkout.execute(ids.sUser, { courseId: ids.course, kind, interval, billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
  const showcase = async () => {
    const rows = await new TeacherRepository().findPublicCoursesByPageSlug(`p-${run}`);
    const row = rows.find((r) => r.id === ids.course)!;
    const monitor = row.monitor ? { name: row.monitor.name, priceCents: row.monitor.priceCents, teacherPercentage: row.monitor.teacher?.teacherPercentage } : null;
    return buildPublicCourseItem({ ...row, monitor } as never, null, policy);
  };
  return { buy, showcase, sent };
}

test('vitrine = checkout nos 4 casos, lendo a vitrine do banco', { skip }, async () => {
  const c = await setup();
  const item = await c.showcase();
  assert.equal(item.purchasable, true); assert.equal(item.combo!.purchasable, true);
  assert.deepEqual(item.purchasableByPeriod, { MONTHLY: true, ANNUAL: true });
  assert.equal((await c.buy('COURSE', 'MONTHLY')).amountCents, item.monthlyPriceCents);
  assert.equal((await c.buy('COURSE', 'ANNUAL')).amountCents, item.annualPriceCents);
  assert.equal((await c.buy('COMBO', 'MONTHLY')).amountCents, item.combo!.monthlyPriceCents);
  assert.equal((await c.buy('COMBO', 'ANNUAL')).amountCents, item.combo!.annualPriceCents);
  assert.deepEqual(c.sent.map((s) => s.amountCents), [item.monthlyPriceCents, item.annualPriceCents, item.combo!.monthlyPriceCents, item.combo!.annualPriceCents]);
});

test('B1: combo com acréscimo abaixo do piso da plataforma fica purchasable=false e o checkout do combo recusa; o curso segue comprável', { skip }, async () => {
  const { CatalogPricingError } = await import('../../payments/domain/gross-pricing.js');
  const c = await setup({ priceCents: 86302, extra: 100 });
  const item = await c.showcase();
  assert.equal(item.purchasable, true);
  assert.ok(item.combo); assert.equal(item.combo!.purchasable, false); assert.deepEqual(item.combo!.purchasableByPeriod, { MONTHLY: false, ANNUAL: false });
  await assert.rejects(() => c.buy('COMBO', 'ANNUAL'), (error) => error instanceof CatalogPricingError);
  await assert.rejects(() => c.buy('COMBO', 'MONTHLY'), (error) => error instanceof CatalogPricingError);
  assert.equal(c.sent.length, 0);
  assert.equal((await c.buy('COURSE', 'ANNUAL')).amountCents, item.annualPriceCents);
});

test('B1: professor com 80% no monitor — combo sem cotação válida não é comprável na vitrine e o checkout recusa', { skip }, async () => {
  const { CatalogPricingError } = await import('../../payments/domain/gross-pricing.js');
  const c = await setup({ monitorTeacherPct: 80, extra: 0 });
  const item = await c.showcase();
  assert.equal(item.combo!.purchasable, false);
  assert.deepEqual(item.combo!.purchasableByPeriod, { MONTHLY: false, ANNUAL: false });
  await assert.rejects(() => c.buy('COMBO', 'ANNUAL'), (error) => error instanceof CatalogPricingError);
  await assert.rejects(() => c.buy('COMBO', 'MONTHLY'), (error) => error instanceof CatalogPricingError);
  assert.equal(c.sent.length, 0);
});

test('B4: combo sem acréscimo some da vitrine e o checkout do combo recusa com COMBO_UNAVAILABLE', { skip }, async () => {
  const { CourseCheckoutComboUnavailableError } = await import('../purchases/course-checkout.use-case.js');
  const c = await setup({ extra: null });
  const item = await c.showcase();
  assert.equal(item.combo, null);
  await assert.rejects(() => c.buy('COMBO', 'ANNUAL'), CourseCheckoutComboUnavailableError);
  assert.equal(c.sent.length, 0);
  assert.equal(item.purchasable, true);
  assert.equal((await c.buy('COURSE', 'ANNUAL')).amountCents, item.annualPriceCents);
});
