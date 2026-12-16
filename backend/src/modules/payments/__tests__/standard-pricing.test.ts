import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { STANDARD_COURSE_ANNUAL_CENTS, STANDARD_MONITOR_MONTHLY_CENTS, STANDARD_PRICING, standardPrice, standardPricingPublic, type StandardInterval, type StandardProduct } from '../domain/standard-pricing.js';
import { standardPricingRoutes } from '../http/standard-pricing.routes.js';
import { assertNoPriceFields } from '../http/price-not-editable.js';

// [produto, período, total, professor, plataforma, parcela anual]
const TABLE: Array<[StandardProduct, StandardInterval, number, number, number, number | null]> = [
  ['MONITOR', 'MONTHLY', 5990, 2995, 2995, null],
  ['MONITOR', 'ANNUAL', 57504, 28752, 28752, 4792],
  ['COURSE', 'MONTHLY', 8990, 6293, 2697, null],
  ['COURSE', 'ANNUAL', 86304, 60413, 25891, 7192],
  ['COMBO', 'MONTHLY', 14990, 9293, 5697, null],
  ['COMBO', 'ANNUAL', 119880, 74319, 45561, 9990],
];

for (const [product, interval, total, teacher, platform, installment] of TABLE) {
  test(`tabela padrão ${product} ${interval}: ${total} = ${teacher} + ${platform}`, () => {
    const quote = standardPrice(product, interval);
    assert.deepEqual([quote.grossCents, quote.teacherCents, quote.platformCents, quote.installmentCents], [total, teacher, platform, installment]);
    assert.equal(quote.teacherCents + quote.platformCents, quote.grossCents);
    assert.equal(quote.serviceMonths, interval === 'ANNUAL' ? 12 : 1);
    if (installment !== null) assert.equal(installment * 12, total);
    // Split do Asaas: % truncado em 4 casas, o professor nunca recebe mais que o combinado.
    assert.match(quote.splitPercentage, /^\d{1,3}\.\d{4}$/);
    assert.ok(Number(quote.splitPercentage) / 100 * quote.grossCents <= quote.teacherCents + 1e-6);
    assert.ok(Number(quote.splitPercentage) / 100 * quote.grossCents > quote.teacherCents - 1);
  });
}

test('espelhos gravados no produto: monitor 5990 (mensal) e curso 86304 (anual)', () => {
  assert.equal(STANDARD_MONITOR_MONTHLY_CENTS, 5990);
  assert.equal(STANDARD_COURSE_ANNUAL_CENTS, 86304);
});

test('tabela imutável e anual do monitor/curso seguem a regra 9,6× (inalterados); combo anual 12x 99,90 = 33,36% de desconto', () => {
  assert.throws(() => { (STANDARD_PRICING as any).MONITOR = {}; }, TypeError);
  assert.equal(Math.floor((5990 * 48 + 2) / 5), 57504);
  assert.equal(Math.floor((8990 * 48 + 2) / 5), 86304);
  assert.equal(119880, 9990 * 12);
});

test('GET /standard devolve a tabela completa sem autenticação', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(standardPricingRoutes, { prefix: '/api/v1/pricing' });
  const response = await app.inject('/api/v1/pricing/standard');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().data, JSON.parse(JSON.stringify(standardPricingPublic())));
  assert.equal(response.json().data.combo.annual.installmentCents, 9990);
  assert.equal((await app.inject('/api/v1/pricing/quote')).statusCode, 404);
});

test('assertNoPriceFields recusa preço, acréscimo de combo e divisão; aceita corpo sem esses campos', () => {
  assert.doesNotThrow(() => assertNoPriceFields({ title: 'x', comboEnabled: true }));
  assert.doesNotThrow(() => assertNoPriceFields(null));
  for (const field of ['priceCents', 'annualPriceCents', 'comboExtraAnnualCents', 'comboExtraCents', 'teacherPercentage', 'splitPercentage']) {
    assert.throws(() => assertNoPriceFields({ title: 'x', [field]: 1 }), (error: any) => error.code === 'PRICE_NOT_EDITABLE' && error.statusCode === 400);
  }
});
