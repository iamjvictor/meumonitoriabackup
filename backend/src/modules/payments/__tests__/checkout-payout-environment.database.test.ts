import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import Fastify from 'fastify';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { prisma } from '../../../lib/prisma.js';
import { CreateCheckoutUseCase } from '../application/commands/create-checkout.use-case.js';
import { PaymentsController } from '../http/payments.controller.js';
import { PaymentCheckoutRepository } from '../infrastructure/persistence/payment-checkout.repository.js';
import { PaymentSubscriptionRepository } from '../infrastructure/persistence/payment-subscription.repository.js';
import { AsaasCheckoutProvider } from '../infrastructure/providers/asaas/asaas-checkout.provider.js';
import type { AsaasEnvironment } from '../infrastructure/providers/asaas/asaas.config.js';

const databaseUrl = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = Boolean(databaseUrl && databaseUrl === process.env.DATABASE_URL && databaseUrl.includes('mm_asaas_flow_test'));
after(() => prisma.$disconnect());

test('checkout: exige carteira aprovada do ambiente em produção e preserva sandbox', { skip: !canRun, timeout: 30_000 }, async (t) => {
  const id = randomUUID();
  const student = await prisma.student.create({
    data: { userId: randomUUID(), email: `student-${id}@example.test`, fullName: 'Aluno de teste' },
  });
  const teacher = await prisma.teacher.create({
    data: {
      userId: randomUUID(), email: `teacher-${id}@example.test`, fullName: 'Professor de teste',
      termsAcceptedAt: new Date(), username: id, pageSlug: id, area: 'Matemática',
      teacherPercentage: 40,
    },
  });
  const monitor = await prisma.monitor.create({
    data: { name: 'Monitor de teste', teacherId: teacher.id, status: 'PUBLISHED', priceCents: 1000, allowPublishWithoutPaymentAccount: true },
  });
  let competingReads = 0;
  let notifyAllRead!: () => void;
  let releaseProvider!: () => void;
  const allRead = new Promise<void>((resolve) => { notifyAllRead = resolve; });
  const providerReleased = new Promise<void>((resolve) => { releaseProvider = resolve; });
  let holdProvider = false;
  class CheckoutRepositoryWithBarrier extends PaymentCheckoutRepository {
    override async findIdempotency(studentId: string, key: string) {
      const existing = await super.findIdempotency(studentId, key);
      if (key === 'concurrent' && holdProvider) {
        if (++competingReads === 8) notifyAllRead();
        await allRead;
      }
      return existing;
    }
  }

  const fakeProviderCalls: Array<{ environment: AsaasEnvironment; body: unknown }> = [];
  function checkoutApp(environment: AsaasEnvironment) {
    const provider = new AsaasCheckoutProvider({
      async request<T>(path: string, request: { body?: unknown }) {
        assert.equal(path, '/checkouts');
        fakeProviderCalls.push({ environment, body: request.body });
        if (holdProvider) await providerReleased;
        return { id: `co-${randomUUID()}` } as T;
      },
    }, environment);
    const repo = new CheckoutRepositoryWithBarrier(environment);
    const controller = new PaymentsController(new CreateCheckoutUseCase(repo, provider, environment), 'https://app.example.test');
    const app = Fastify();
    t.after(() => app.close());
    app.setErrorHandler(createErrorHandler(() => {}));
    app.addHook('onRequest', async (request) => {
      request.user = { id: student.userId, emailVerified: true, role: 'student' };
    });
    app.post('/checkout', controller.create.bind(controller));
    return app;
  }
  const production = checkoutApp('production');
  const sandbox = checkoutApp('sandbox');
  const checkout = (app: typeof production, interval: 'MONTHLY' | 'ANNUAL', key: string = interval, billingType: 'PIX' | 'CREDIT_CARD' = 'CREDIT_CARD') =>
    app.inject({ method: 'POST', url: '/checkout', headers: { 'idempotency-key': key }, payload: { monitorId: monitor.id, interval, billingType } });

  for (const interval of ['MONTHLY', 'ANNUAL'] as const) {
    const response = await checkout(production, interval);
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'TEACHER_PAYOUT_UNAVAILABLE');
  }
  assert.equal(fakeProviderCalls.length, 0);
  assert.equal(await prisma.paymentOrder.count({ where: { studentId: student.id } }), 0);
  assert.equal(await prisma.paymentSubscription.count({ where: { studentId: student.id } }), 0);
  assert.equal(await prisma.paymentIdempotencyKey.count({ where: { studentId: student.id } }), 0);

  const underFloor = await checkout(sandbox, 'MONTHLY');
  assert.equal(underFloor.statusCode, 409);
  assert.equal(underFloor.json().error.code, 'PRICE_BELOW_PLATFORM_FLOOR');
  assert.equal(await prisma.paymentOrder.count({ where: { studentId: student.id } }), 0);
  assert.equal(await prisma.paymentIdempotencyKey.count({ where: { studentId: student.id } }), 0);
  assert.equal(fakeProviderCalls.length, 0);
  await prisma.monitor.update({ where: { id: monitor.id }, data: { priceCents: 6000 } });

  const sandboxCheckout = await checkout(sandbox, 'MONTHLY');
  assert.equal(sandboxCheckout.statusCode, 201, sandboxCheckout.body);
  assert.deepEqual((fakeProviderCalls[0]?.body as { splits: unknown }).splits, []);
  assert.equal((await prisma.paymentOrder.findUniqueOrThrow({ where: { id: sandboxCheckout.json().data.orderId } })).splitPolicy, 'NONE');
  await prisma.paymentIdempotencyKey.updateMany({
    where: { resourceId: sandboxCheckout.json().data.orderId },
    data: { operation: 'CREATE_CHECKOUT' },
  });
  await prisma.monitor.update({ where: { id: monitor.id }, data: { priceCents: 1000 } });
  assert.equal((await checkout(sandbox, 'MONTHLY')).json().data.orderId, sandboxCheckout.json().data.orderId);
  await prisma.monitor.update({ where: { id: monitor.id }, data: { priceCents: 6000 } });

  await prisma.paymentAccount.create({
    data: { teacherId: teacher.id, environment: 'SANDBOX', walletId: `sandbox-${id}`, status: 'APPROVED', generalStatus: 'APPROVED', webhookSyncNextAttemptAt: null },
  });
  const noProductionAccount = await checkout(production, 'MONTHLY');
  assert.equal(noProductionAccount.statusCode, 409);
  assert.equal(fakeProviderCalls.length, 1);

  const walletId = `production-${id}`;
  const productionAccount = await prisma.paymentAccount.create({
    data: { teacherId: teacher.id, environment: 'PRODUCTION', walletId, status: 'APPROVED', generalStatus: 'APPROVED', webhookSyncNextAttemptAt: null },
  });

  // A mesma chave nos dois ambientes deve criar pedidos independentes.
  const monthly = await checkout(production, 'MONTHLY');
  assert.equal(monthly.statusCode, 201, monthly.body);
  assert.notEqual(monthly.json().data.orderId, sandboxCheckout.json().data.orderId);
  const monthlyRetry = await checkout(production, 'MONTHLY');
  assert.equal(monthlyRetry.statusCode, 201, monthlyRetry.body);
  assert.equal(monthlyRetry.json().data.orderId, monthly.json().data.orderId);
  const annual = await checkout(production, 'ANNUAL');
  assert.equal(annual.statusCode, 201, annual.body);
  const monthlyPix = await checkout(production, 'MONTHLY', 'monthly-pix', 'PIX');
  assert.equal(monthlyPix.statusCode, 201, monthlyPix.body);

  assert.equal(fakeProviderCalls.length, 4);
  const commands = fakeProviderCalls.slice(1).map(({ environment, body }) => {
    assert.equal(environment, 'production');
    return body as { splits: unknown; chargeTypes: string[]; subscription?: { cycle: string } };
  });
  assert.deepEqual(commands.map((command) => command.chargeTypes), [['RECURRENT'], ['DETACHED', 'INSTALLMENT'], ['DETACHED']]);
  assert.equal(commands[0]?.subscription?.cycle, 'MONTHLY');
  assert.equal(commands[1]?.subscription, undefined);
  assert.equal(commands[2]?.subscription, undefined);
  for (const command of commands) assert.deepEqual(command.splits, [{ walletId, percentageValue: 40 }]);

  const productionSubscription = monthly.json().data.subscriptionId as string;
  const sandboxSubscription = sandboxCheckout.json().data.subscriptionId as string;
  assert.equal(await new PaymentSubscriptionRepository('production').findForStudent(sandboxSubscription, student.id), null);
  assert.equal(await new PaymentSubscriptionRepository('sandbox').findForStudent(productionSubscription, student.id), null);
  assert.deepEqual((await new PaymentSubscriptionRepository('sandbox').listForStudent(student.id)).map((item) => item.id), [sandboxSubscription]);

  holdProvider = true;
  let completedWhilePending = 0;
  const requests = Array.from({ length: 8 }, () => checkout(production, 'MONTHLY', 'concurrent').then((response) => {
    if (++completedWhilePending === 7) releaseProvider();
    return response;
  }));
  const concurrent = await Promise.all(requests);
  holdProvider = false;
  assert.deepEqual(concurrent.map(({ statusCode }) => statusCode).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
  for (const response of concurrent.filter(({ statusCode }) => statusCode === 409)) {
    assert.equal(response.json().error.code, 'CHECKOUT_PENDING');
  }
  assert.equal(fakeProviderCalls.length, 5);
  const winningOrderId = concurrent.find(({ statusCode }) => statusCode === 201)!.json().data.orderId;
  assert.equal((await checkout(production, 'MONTHLY', 'concurrent')).json().data.orderId, winningOrderId);
  assert.equal(await prisma.paymentOrder.count({ where: { studentId: student.id, environment: 'PRODUCTION' } }), 4);
  assert.equal(await prisma.paymentCheckout.count({ where: { orderId: winningOrderId } }), 1);

  await prisma.paymentSubscription.update({ where: { id: productionSubscription }, data: {
    status: 'ACTIVE', currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 86_400_000),
  } });
  await prisma.paymentSubscriptionItem.updateMany({ where: { subscriptionId: productionSubscription }, data: { status: 'ACTIVE' } });
  const blocked = await checkout(production, 'ANNUAL', 'active-duplicate');
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error.code, 'SUBSCRIPTION_ALREADY_ACTIVE');
  assert.equal(fakeProviderCalls.length, 5);
  assert.equal(await prisma.paymentIdempotencyKey.count({ where: { studentId: student.id, key: 'active-duplicate' } }), 0);
  assert.equal((await checkout(production, 'MONTHLY')).json().data.orderId, monthly.json().data.orderId);

  await prisma.paymentSubscription.update({ where: { id: productionSubscription }, data: { currentPeriodEnd: new Date(Date.now() - 1_000) } });
  const productionRepo = new PaymentCheckoutRepository('production');
  const publishedBeforeSuspension = await productionRepo.findPublishedMonitor(monitor.id);
  assert.ok(publishedBeforeSuspension);
  await prisma.paymentAccount.update({ where: { id: productionAccount.id }, data: { status: 'SUSPENDED' } });
  const existingOrders = await prisma.paymentOrder.count({ where: { studentId: student.id } });
  await assert.rejects(productionRepo.createIntent({
    studentId: student.id, monitor: publishedBeforeSuspension, interval: 'MONTHLY',
    idempotencyKey: 'stale-approval', requestFingerprint: 'stale-approval',
  }), { name: 'CheckoutTeacherPayoutUnavailableError' });
  assert.equal(await prisma.paymentOrder.count({ where: { studentId: student.id } }), existingOrders);
  assert.equal(await prisma.paymentIdempotencyKey.count({ where: { studentId: student.id, key: 'stale-approval' } }), 0);
  assert.equal((await checkout(production, 'MONTHLY')).statusCode, 409, 'não devolve o link ao perder a aprovação');
  assert.equal(fakeProviderCalls.length, 5);

  // Os valores vêm do catálogo e passam pelo pedido, pelos snapshots e pelo adaptador Asaas.
  await prisma.teacher.update({ where: { id: teacher.id }, data: { teacherPercentage: 60 } });
  const ordersBeforeBoundary = await prisma.paymentOrder.count({ where: { studentId: student.id } });
  for (const [priceCents, errorCode] of [[7474, 'PRICE_BELOW_PLATFORM_FLOOR'], [100000001, 'CATALOG_PRICE_OUT_OF_RANGE']] as const) {
    await prisma.monitor.update({ where: { id: monitor.id }, data: { priceCents } });
    const quoteRejected = await checkout(sandbox, 'ANNUAL', `boundary-${priceCents}`);
    assert.equal(quoteRejected.statusCode, 409);
    assert.equal(quoteRejected.json().error.code, errorCode);
  }
  assert.equal(fakeProviderCalls.length, 5);
  assert.equal(await prisma.paymentOrder.count({ where: { studentId: student.id } }), ordersBeforeBoundary);
  for (const [priceCents, expectedAnnual] of [[7475, 71760], [100000000, 960000000]] as const) {
    await prisma.monitor.update({ where: { id: monitor.id }, data: { priceCents } });
    const accepted = await checkout(sandbox, 'ANNUAL', `boundary-${priceCents}`);
    assert.equal(accepted.statusCode, 201, accepted.body);
    assert.equal(accepted.json().data.amountCents, expectedAnnual);
    const order = await prisma.paymentOrder.findUniqueOrThrow({
      where: { id: accepted.json().data.orderId }, include: { items: true },
    });
    assert.equal(order.grossCents, expectedAnnual);
    assert.equal(order.items[0]?.priceCentsSnapshot, expectedAnnual);
    assert.equal((fakeProviderCalls.at(-1)?.body as { items: Array<{ value: number }> }).items[0]?.value, expectedAnnual / 100);
  }
});
