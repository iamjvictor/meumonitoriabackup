import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../../core/errors/error-handler.js';
import { loadGrossPricingPolicy } from '../../../payments/gross-pricing-policy.js';
import type { HostedCheckoutCommand } from '../../../payments/domain/ports/payment-provider.port.js';
import { AsaasApiError } from '../../../payments/infrastructure/providers/asaas/asaas-http.client.js';
import {
  CheckoutTeacherPayoutUnavailableError, CourseCheckoutAlreadyEnrolledError, CourseCheckoutComboUnavailableError, CourseCheckoutPendingError, CreateCourseCheckoutUseCase,
  PurchaseIdempotencyKeyReusedError, type CourseCheckoutRepository, type CourseIntent, type PurchasableCourse,
} from '../course-checkout.use-case.js';
import { courseCheckoutRoutes } from '../course-checkout.routes.js';

const policy = loadGrossPricingPolicy({});
const approved = { walletId: 'wallet-prof', status: 'APPROVED', generalStatus: 'APPROVED' };
const course = (over: Partial<PurchasableCourse> = {}): PurchasableCourse => ({
  id: '11111111-1111-4111-8111-111111111111', title: 'Curso X', priceCents: 86304, comboExtraAnnualCents: 19200, teacherId: 't1',
  teacher: { id: 't1', currentPaymentAccount: approved }, monitor: { id: 'm1', name: 'Monitor X', priceCents: 5990, teacherId: 't1', teacherPercentage: new Prisma.Decimal(50) }, ...over,
});

function fake(opts: { course?: PurchasableCourse | null; enrolled?: boolean } = {}) {
  const intents = new Map<string, { fingerprint: string; intent: CourseIntent; failed: boolean }>();
  const created: Array<Parameters<CourseCheckoutRepository['createIntent']>[0]> = [];
  const repo: CourseCheckoutRepository & { created: typeof created; intents: typeof intents; failedMarks: string[] } = {
    created, intents, failedMarks: [],
    findStudentByUserId: async (userId) => (userId === 'ghost' ? null : { id: 'student-1', role: userId === 'teacher-user' ? 'teacher' : 'student' }),
    findPurchasableCourse: async () => (opts.course === undefined ? course() : opts.course),
    hasActiveEnrollment: async () => Boolean(opts.enrolled),
    findIntentByKey: async (_s, key) => intents.get(key) ?? null,
    resetFailed: async (_s, key) => { intents.delete(key); },
    createIntent: async (input) => {
      created.push(input);
      const { purchaseFingerprint } = await import('../course-purchase.service.js');
      const intent: CourseIntent = { purchaseId: input.purchaseId, status: 'PENDING', kind: input.kind, amountCents: input.quote.grossCents, checkoutUrl: null, expiresAt: null, reused: false };
      intents.set(input.idempotencyKey, { fingerprint: purchaseFingerprint({ courseId: input.course.id, kind: input.kind, interval: input.interval, billingType: input.billingType }), intent, failed: false });
      return intent;
    },
    saveCheckout: async (id, checkout) => { const found = [...intents.values()].find((v) => v.intent.purchaseId === id)!; found.intent = { ...found.intent, checkoutUrl: checkout.checkoutUrl }; return found.intent; },
    markCheckoutCreationFailed: async (id) => { repo.failedMarks.push(id); const found = [...intents.values()].find((v) => v.intent.purchaseId === id)!; found.failed = true; },
  };
  return repo;
}
function provider(fail?: unknown) {
  const calls: HostedCheckoutCommand[] = [];
  return { calls, createHostedCheckout: async (c: HostedCheckoutCommand) => { calls.push(c); if (fail) throw fail; return { providerCheckoutId: 'chk_1', checkoutUrl: 'https://sandbox.asaas.com/checkoutSession/show/chk_1', expiresAt: null }; } };
}
const run = (repo: CourseCheckoutRepository, p: ReturnType<typeof provider>, env: 'sandbox' | 'production' = 'sandbox') => new CreateCourseCheckoutUseCase(repo, p, policy, env);
const base = { courseId: '11111111-1111-4111-8111-111111111111', returnBaseUrl: 'https://app.exemplo.com/' };

test('curso mensal no cartão = RECURRENT/MONTHLY; valor e split vêm do catálogo; sem plano anual de parcelamento', async () => {
  const repo = fake(), p = provider();
  const result = await run(repo, p).execute('u1', { ...base, kind: 'COURSE', interval: 'MONTHLY', idempotencyKey: 'k1' });
  const cmd = p.calls[0]!;
  assert.equal(cmd.chargeType, 'RECURRENT'); assert.equal(cmd.cycle, 'MONTHLY'); assert.equal(cmd.chargeTypes, undefined);
  assert.equal(cmd.amountCents, repo.created[0]!.quote.grossCents); assert.equal(result.amountCents, cmd.amountCents);
  assert.deepEqual(cmd.splits, [{ walletId: 'wallet-prof', percentage: repo.created[0]!.quote.splitPercentage }]);
  assert.equal(cmd.externalReference, result.purchaseId); assert.equal(cmd.successUrl, `https://app.exemplo.com/checkout/retorno?orderId=${result.purchaseId}&status=success`);
  assert.ok(result.checkoutUrl);
});

test('anual no cartão = DETACHED + INSTALLMENT até 12x; Pix = DETACHED sem recorrência', async () => {
  const annual = provider(); await run(fake(), annual).execute('u1', { ...base, kind: 'COURSE', interval: 'ANNUAL', idempotencyKey: 'k1' });
  assert.equal(annual.calls[0]!.chargeType, 'DETACHED'); assert.deepEqual(annual.calls[0]!.chargeTypes, ['DETACHED', 'INSTALLMENT']); assert.equal(annual.calls[0]!.maxInstallmentCount, 12);
  const pix = provider(); await run(fake(), pix).execute('u1', { ...base, kind: 'COURSE', interval: 'MONTHLY', billingType: 'PIX', idempotencyKey: 'k2' });
  assert.equal(pix.calls[0]!.chargeType, 'DETACHED'); assert.equal(pix.calls[0]!.cycle, undefined); assert.equal(pix.calls[0]!.billingType, 'PIX');
});

test('combo soma o monitor, mantém o professor do curso no split e exige monitor do mesmo professor', async () => {
  const repo = fake(), p = provider();
  const combo = await run(repo, p).execute('u1', { ...base, kind: 'COMBO', interval: 'MONTHLY', idempotencyKey: 'k1' });
  const solo = await run(fake(), provider()).execute('u1', { ...base, kind: 'COURSE', interval: 'MONTHLY', idempotencyKey: 'k1' });
  assert.ok(combo.amountCents > solo.amountCents); assert.equal(repo.created[0]!.kind, 'COMBO');
  await assert.rejects(() => run(fake({ course: course({ monitor: null }) }), provider()).execute('u1', { ...base, kind: 'COMBO', idempotencyKey: 'k' }), CourseCheckoutComboUnavailableError);
  await assert.rejects(() => run(fake({ course: course({ monitor: { id: 'm', name: 'M', priceCents: 5990, teacherId: 'outro', teacherPercentage: new Prisma.Decimal(50) } }) }), provider()).execute('u1', { ...base, kind: 'COMBO', idempotencyKey: 'k' }), CourseCheckoutComboUnavailableError);
});

test('B4: combo sem acréscimo cadastrado é recusado no checkout (mesma regra da vitrine, que não mostra o combo)', async () => {
  await assert.rejects(() => run(fake({ course: course({ comboExtraAnnualCents: null }) }), provider()).execute('u1', { ...base, kind: 'COMBO', idempotencyKey: 'k' }), CourseCheckoutComboUnavailableError);
  const solo = await run(fake({ course: course({ comboExtraAnnualCents: null }) }), provider()).execute('u1', { ...base, kind: 'COURSE', idempotencyKey: 'k2' });
  assert.ok(solo.checkoutUrl);
});

test('conta de repasse não aprovada: produção recusa e não cria nada; sandbox cria sem split', async () => {
  const noAccount = course({ teacher: { id: 't1', currentPaymentAccount: { walletId: 'w', status: 'PENDING', generalStatus: null } } });
  const repo = fake({ course: noAccount }), p = provider();
  await assert.rejects(() => run(repo, p, 'production').execute('u1', { ...base, kind: 'COURSE', idempotencyKey: 'k1' }), CheckoutTeacherPayoutUnavailableError);
  assert.equal(repo.created.length, 0); assert.equal(p.calls.length, 0);
  const sandbox = provider(); await run(fake({ course: noAccount }), sandbox, 'sandbox').execute('u1', { ...base, kind: 'COURSE', idempotencyKey: 'k1' });
  assert.deepEqual(sandbox.calls[0]!.splits, []);
});

test('idempotência: mesma chave devolve a mesma cobrança sem nova chamada; outro pedido com a chave é recusado; aluno já matriculado é recusado', async () => {
  const repo = fake(), p = provider(), uc = run(repo, p);
  const first = await uc.execute('u1', { ...base, kind: 'COURSE', interval: 'MONTHLY', idempotencyKey: 'k1' });
  const again = await uc.execute('u1', { ...base, kind: 'COURSE', interval: 'MONTHLY', idempotencyKey: 'k1' });
  assert.equal(again.purchaseId, first.purchaseId); assert.equal(again.reused, true); assert.equal(p.calls.length, 1); assert.equal(repo.created.length, 1);
  await assert.rejects(() => uc.execute('u1', { ...base, kind: 'COURSE', interval: 'ANNUAL', idempotencyKey: 'k1' }), PurchaseIdempotencyKeyReusedError);
  await assert.rejects(() => run(fake({ enrolled: true }), provider()).execute('u1', { ...base, kind: 'COURSE', idempotencyKey: 'k9' }), CourseCheckoutAlreadyEnrolledError);
  repo.intents.set('pendente', { fingerprint: 'x', intent: { ...first, checkoutUrl: null }, failed: false });
});

test('provedor recusa: marca falha, permite nova tentativa com a mesma chave; erro de carteira vira repasse indisponível', async () => {
  const repo = fake();
  const rejection = new AsaasApiError(422, 'x', { descriptions: ['Carteira de split inválida'] } as never);
  await assert.rejects(() => run(repo, provider(rejection)).execute('u1', { ...base, kind: 'COURSE', idempotencyKey: 'k1' }), CheckoutTeacherPayoutUnavailableError);
  assert.equal(repo.failedMarks.length, 1);
  const retry = await run(repo, provider()).execute('u1', { ...base, kind: 'COURSE', idempotencyKey: 'k1' });
  assert.ok(retry.checkoutUrl); assert.equal(repo.created.length, 2);
});

test('rota: 401/403/422, chave obrigatória, 201 e 200 na repetição; preço do cliente é rejeitado (strict)', async () => {
  const repo = fake(), uc = run(repo, provider());
  const build = async (user: { id: string; role: string } | null) => {
    const app = Fastify(); app.setErrorHandler(createErrorHandler(() => undefined));
    await app.register(async (a) => courseCheckoutRoutes(a, { useCase: uc, returnBaseUrl: 'https://app', auth: async (request: any, reply: any) => { if (!user) return reply.code(401).send({ error: 'x' }); request.user = user; } }), { prefix: '/api/v1' });
    return app;
  };
  const body = { courseId: base.courseId, kind: 'COURSE', interval: 'MONTHLY' };
  assert.equal((await (await build(null)).inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: body })).statusCode, 401);
  assert.equal((await (await build({ id: 't', role: 'teacher' })).inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: body, headers: { 'idempotency-key': 'a' } })).statusCode, 403);
  const app = await build({ id: 'u1', role: 'student' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: { ...body, amountCents: 1 }, headers: { 'idempotency-key': 'a' } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: { ...body, kind: 'X' }, headers: { 'idempotency-key': 'a' } })).statusCode, 422);
  const noKey = await app.inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: body }); assert.equal(noKey.statusCode, 422); assert.equal(noKey.json().error?.code ?? noKey.json().code, 'IDEMPOTENCY_KEY_REQUIRED');
  const first = await app.inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: body, headers: { 'idempotency-key': 'a' } });
  assert.equal(first.statusCode, 201); assert.ok(first.json().data.checkoutUrl);
  const again = await app.inject({ method: 'POST', url: '/api/v1/payments/course-checkout', payload: body, headers: { 'idempotency-key': 'a' } });
  assert.equal(again.statusCode, 200); assert.equal(again.json().data.purchaseId, first.json().data.purchaseId);
});
