/** Professor não aprovado (pending): não publica, não vende e não aparece na vitrine; conta de recebimento é a do ambiente atual (Postgres real, provedor MOCK). */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { loadGrossPricingPolicy } from '../../payments/gross-pricing-policy.js';

const url = process.env.VIDEO_TEST_DATABASE_URL;
const skip = !url;
const policy = loadGrossPricingPolicy({});

async function setup(status: string) {
  process.env.DATABASE_URL = url!; process.env.ASAAS_ENV = 'sandbox';
  const { prisma } = await import('../../../lib/prisma.js');
  const { TeacherRepository } = await import('../../../repositories/teacher.repository.js');
  const { CreateCourseCheckoutUseCase, CourseCheckoutCourseNotFoundError } = await import('../purchases/course-checkout.use-case.js');
  const { PrismaCourseCheckoutRepository } = await import('../purchases/course-checkout.repository.js');
  const { videoCoursesRoutes } = await import('../video-courses.routes.js');
  const { createErrorHandler } = await import('../../../core/errors/error-handler.js');
  const id = () => randomUUID(); const run = id().slice(0, 8);
  const ids = { tUser: id(), teacher: id(), monitor: id(), course: id(), sUser: id(), student: id(), accSandbox: id(), accProd: id() };
  const x = (sql: string, ...p: unknown[]) => prisma.$executeRawUnsafe(sql, ...p);
  await x(`INSERT INTO teachers (id, status, user_id, full_name, email, username, area, page_slug, terms_accepted_at, updated_at) VALUES ($1::uuid, $2, $3::uuid, 'Prof', $4, $4, 'a', $4, now(), now())`, ids.teacher, status, ids.tUser, `p-${run}`);
  await x(`INSERT INTO payment_accounts (id, teacher_id, environment, revision, status, general_status, wallet_id, updated_at) VALUES ($1::uuid, $2::uuid, 'SANDBOX', 1, 'APPROVED', 'APPROVED', $3, now())`, ids.accSandbox, ids.teacher, `ws-${run}`);
  await x(`INSERT INTO monitors (id, teacher_id, name, status, price_cents, updated_at) VALUES ($1::uuid, $2::uuid, 'Monitor T', 'PUBLISHED', 5990, now())`, ids.monitor, ids.teacher);
  await x(`INSERT INTO video_courses (id, teacher_id, monitor_id, title, status, price_cents, combo_extra_annual_cents, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'Curso T', 'PUBLISHED', 86304, 19200, now())`, ids.course, ids.teacher, ids.monitor);
  await x(`INSERT INTO students (id, user_id, full_name, email, updated_at) VALUES ($1::uuid, $2::uuid, 'Aluno', $3, now())`, ids.student, ids.sUser, `a-${run}@exemplo.com`);
  const calls: unknown[] = [];
  const provider = { createHostedCheckout: async (cmd: unknown) => { calls.push(cmd); return { providerCheckoutId: `chk_${id().slice(0, 8)}`, checkoutUrl: 'https://sandbox.asaas.com/x', expiresAt: null }; } };
  const checkout = new CreateCourseCheckoutUseCase(new PrismaCourseCheckoutRepository('sandbox'), provider as never, policy, 'sandbox');
  const buy = (kind: 'COURSE' | 'COMBO') => checkout.execute(ids.sUser, { courseId: ids.course, kind, interval: 'ANNUAL', billingType: 'PIX', idempotencyKey: id(), returnBaseUrl: 'https://app' });
  const showcaseIds = async () => (await new TeacherRepository().findPublicCoursesByPageSlug(`p-${run}`)).map((r) => r.id);
  const publish = async () => {
    const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
    await app.register(videoCoursesRoutes, { db: prisma as never, storageEnv: {}, auth: async (request: any) => { request.user = { id: ids.tUser, role: 'teacher' }; } } as never);
    try { const r = await app.inject({ method: 'POST', url: `/${ids.course}/publish` }); return (r.json().error?.details?.pending ?? []).map((p: { code: string }) => p.code) as string[]; } finally { await app.close(); }
  };
  const cleanup = async () => {
    await x(`UPDATE teachers SET current_payment_account_id = NULL WHERE id = $1::uuid`, ids.teacher);
    await x(`DELETE FROM video_course_purchases WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM payment_subscription_items WHERE student_id = $1::uuid`, ids.student); await x(`DELETE FROM payment_subscriptions WHERE student_id = $1::uuid`, ids.student);
    await x(`DELETE FROM payment_checkouts WHERE order_id IN (SELECT id FROM payment_orders WHERE student_id = $1::uuid)`, ids.student);
    await x(`DELETE FROM payment_order_items WHERE order_id IN (SELECT id FROM payment_orders WHERE student_id = $1::uuid)`, ids.student); await x(`DELETE FROM payment_orders WHERE student_id = $1::uuid`, ids.student); await x(`DELETE FROM video_courses WHERE id = $1::uuid`, ids.course);
    await x(`DELETE FROM monitors WHERE id = $1::uuid`, ids.monitor); await x(`DELETE FROM students WHERE id = $1::uuid`, ids.student);
    await x(`DELETE FROM payment_accounts WHERE teacher_id = $1::uuid`, ids.teacher); await x(`DELETE FROM teachers WHERE id = $1::uuid`, ids.teacher); await prisma.$disconnect();
  };
  return { prisma, ids, x, buy, calls, showcaseIds, publish, cleanup, CourseCheckoutCourseNotFoundError };
}

test('professor pending: curso e combo publicados NÃO são vendidos (404) e somem da vitrine; ao virar active voltam', { skip }, async () => {
  const c = await setup('pending');
  try {
    await assert.rejects(() => c.buy('COURSE'), c.CourseCheckoutCourseNotFoundError);
    await assert.rejects(() => c.buy('COMBO'), c.CourseCheckoutCourseNotFoundError);
    assert.equal(c.calls.length, 0); assert.equal(await c.prisma.videoCoursePurchase.count({ where: { studentId: c.ids.student } }), 0);
    assert.deepEqual(await c.showcaseIds(), []);
    for (const status of ['active', 'ACTIVE']) {
      await c.x(`UPDATE teachers SET status = $1 WHERE id = $2::uuid`, status, c.ids.teacher);
      assert.deepEqual(await c.showcaseIds(), [c.ids.course], status);
    }
    await c.x(`UPDATE teachers SET status = 'active' WHERE id = $1::uuid`, c.ids.teacher);
    assert.ok((await c.buy('COURSE')).checkoutUrl); assert.ok((await c.buy('COMBO')).checkoutUrl);
  } finally { await c.cleanup(); }
});

test('publicação: pending => TEACHER_NOT_ACTIVE; active libera; a conta checada é a do ambiente (FK apontando para produção não vale)', { skip }, async () => {
  const c = await setup('pending');
  try {
    assert.ok((await c.publish()).includes('TEACHER_NOT_ACTIVE'));
    await c.x(`UPDATE teachers SET status = 'active' WHERE id = $1::uuid`, c.ids.teacher);
    // conta SANDBOX ainda não aprovada (revisão mais nova) + conta PRODUCTION aprovada apontada pelo FK
    await c.x(`UPDATE payment_accounts SET revision = 1, status = 'PENDING', general_status = NULL WHERE id = $1::uuid`, c.ids.accSandbox);
    await c.x(`INSERT INTO payment_accounts (id, teacher_id, environment, revision, status, general_status, wallet_id, updated_at) VALUES ($1::uuid, $2::uuid, 'PRODUCTION', 1, 'APPROVED', 'APPROVED', $3, now())`, c.ids.accProd, c.ids.teacher, `wp-${c.ids.accProd.slice(0, 8)}`);
    await c.x(`UPDATE teachers SET current_payment_account_id = $1::uuid WHERE id = $2::uuid`, c.ids.accProd, c.ids.teacher);
    let pending = await c.publish();
    assert.ok(!pending.includes('TEACHER_NOT_ACTIVE')); assert.ok(pending.includes('PAYOUT_ACCOUNT_NOT_READY'), 'FK de produção não pode valer em sandbox');
    await c.x(`UPDATE payment_accounts SET status = 'APPROVED', general_status = 'APPROVED' WHERE id = $1::uuid`, c.ids.accSandbox);
    pending = await c.publish();
    assert.ok(!pending.includes('PAYOUT_ACCOUNT_NOT_READY'), 'conta do ambiente aprovada libera, mesmo com o FK em outra conta');
  } finally { await c.cleanup(); }
});
