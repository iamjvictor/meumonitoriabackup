import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteCoursePurchase } from '../course-purchase.pricing.js';
import { STANDARD_PRICING, standardPrice } from '../../../payments/domain/standard-pricing.js';

const cases = [
  ['COURSE', 'MONTHLY', 8990, 6293, 2697, 1],
  ['COURSE', 'ANNUAL', 86304, 60413, 25891, 12],
  ['COMBO', 'MONTHLY', 14990, 9293, 5697, 1],
  ['COMBO', 'ANNUAL', 119880, 74319, 45561, 12],
] as const;

for (const [kind, interval, gross, teacher, platform, months] of cases) {
  test(`${kind} ${interval}: ${gross} = ${teacher} + ${platform} (tabela padrão)`, () => {
    const quote = quoteCoursePurchase({ kind, interval });
    assert.deepEqual([quote.grossCents, quote.teacherCents, quote.platformCents, quote.serviceMonths], [gross, teacher, platform, months]);
    assert.equal(quote.teacherCents + quote.platformCents, quote.grossCents);
    // O Asaas recebe o % truncado: o professor nunca recebe mais que teacherCents.
    assert.ok(Number(quote.splitPercentage) / 100 * quote.grossCents <= quote.teacherCents + 1e-6);
  });
}

test('parcela anual × 12 = total anual (monitor 4792, curso 7192, combo 9990)', () => {
  assert.deepEqual(['MONITOR', 'COURSE', 'COMBO'].map((p) => standardPrice(p as never, 'ANNUAL').installmentCents), [4792, 7192, 9990]);
  for (const product of Object.values(STANDARD_PRICING)) assert.equal(product.annual.installmentCents * 12, product.annual.totalCents);
});

test('a cotação ignora qualquer dado do produto: só tipo e período entram', () => {
  assert.deepEqual(quoteCoursePurchase({ kind: 'COMBO', interval: 'ANNUAL', coursePriceCents: 1, comboExtraAnnualCents: 1 } as never), quoteCoursePurchase({ kind: 'COMBO', interval: 'ANNUAL' }));
});
