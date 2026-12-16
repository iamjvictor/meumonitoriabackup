import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import { buildPublicCourseItem, type PublicCourseRow } from '../public-course-catalog.js';
import { CreateCourseCheckoutUseCase, type CourseCheckoutRepository, type CourseIntent, type PurchasableCourse } from '../purchases/course-checkout.use-case.js';
import type { HostedCheckoutCommand } from '../../payments/domain/ports/payment-provider.port.js';

// O preço da vitrine tem de ser exatamente o que o checkout cobra, nos 4 casos (curso/combo × mensal/anual).
const COURSE_ID = '11111111-1111-4111-8111-111111111111';
const PRICE = 86304, EXTRA = 19200, MONITOR_PRICE = 5990;

const row = (over: Partial<PublicCourseRow> = {}): PublicCourseRow => ({
  id: COURSE_ID, title: 'Curso X', description: null, coverKey: null, priceCents: PRICE, monitorId: 'm1',
  monitor: { name: 'Monitor X' },
  modules: [{ _count: { lessons: 2 } }], comboExtraAnnualCents: EXTRA, ...over,
});

async function charged(kind: 'COURSE' | 'COMBO', interval: 'MONTHLY' | 'ANNUAL'): Promise<number> {
  const course: PurchasableCourse = {
    id: COURSE_ID, title: 'Curso X', priceCents: PRICE, comboExtraAnnualCents: EXTRA, teacherId: 't1',
    teacher: { id: 't1', currentPaymentAccount: { walletId: 'w', status: 'APPROVED', generalStatus: 'APPROVED' } },
    monitor: { id: 'm1', name: 'Monitor X', priceCents: MONITOR_PRICE, teacherId: 't1', teacherPercentage: new Prisma.Decimal(50) },
  };
  const commands: HostedCheckoutCommand[] = [];
  const repo: CourseCheckoutRepository = {
    findStudentByUserId: async () => ({ id: 's1', role: 'student' }),
    findPurchasableCourse: async () => course,
    hasActiveEnrollment: async () => false,
    findIntentByKey: async () => null,
    resetFailed: async () => undefined,
    createIntent: async (input) => ({ purchaseId: input.purchaseId, status: 'PENDING', kind: input.kind, amountCents: input.quote.grossCents, checkoutUrl: null, expiresAt: null, reused: false } satisfies CourseIntent),
    saveCheckout: async (id, checkout) => ({ purchaseId: id, status: 'PENDING', kind, amountCents: commands[0]!.amountCents, checkoutUrl: checkout.checkoutUrl, expiresAt: null, reused: false }),
    markCheckoutCreationFailed: async () => undefined,
  };
  const provider = { createHostedCheckout: async (c: HostedCheckoutCommand) => { commands.push(c); return { providerCheckoutId: 'c', checkoutUrl: 'https://x', expiresAt: null }; } };
  const result = await new CreateCourseCheckoutUseCase(repo, provider as never, 'sandbox').execute('u1', { courseId: COURSE_ID, kind, interval, idempotencyKey: `k-${kind}-${interval}`, returnBaseUrl: 'https://app.test' });
  assert.equal(result.amountCents, commands[0]!.amountCents);
  return commands[0]!.amountCents;
}

test('vitrine = checkout nos 4 casos (curso/combo × mensal/anual)', async () => {
  const item = buildPublicCourseItem(row(), null);
  assert.equal(item.purchasable, true);
  assert.equal(item.monthlyPriceCents, await charged('COURSE', 'MONTHLY'));
  assert.equal(item.annualPriceCents, await charged('COURSE', 'ANNUAL'));
  assert.equal(item.combo!.monthlyPriceCents, await charged('COMBO', 'MONTHLY'));
  assert.equal(item.combo!.annualPriceCents, await charged('COMBO', 'ANNUAL'));
});

test('valores exatos da tabela em centavos, iguais na vitrine e no checkout', async () => {
  const item = buildPublicCourseItem(row(), null);
  assert.deepEqual([item.monthlyPriceCents, item.annualPriceCents, item.combo!.monthlyPriceCents, item.combo!.annualPriceCents], [8990, 86304, 14990, 119880]);
  assert.deepEqual([await charged('COURSE', 'MONTHLY'), await charged('COURSE', 'ANNUAL'), await charged('COMBO', 'MONTHLY'), await charged('COMBO', 'ANNUAL')], [8990, 86304, 14990, 119880]);
});

test('curso antigo com preço gravado diferente continua cobrando a tabela', async () => {
  assert.equal(buildPublicCourseItem(row({ priceCents: 100 }), null).purchasable, true);
  assert.equal(buildPublicCourseItem(row({ priceCents: 100 }), null).annualPriceCents, 86304);
});
