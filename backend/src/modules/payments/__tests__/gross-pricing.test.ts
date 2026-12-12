import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { CatalogPriceOutOfRangeError, MAX_CATALOG_PRICE_CENTS, MAX_STORABLE_AMOUNT_CENTS, monitorCheckoutAmountCents, quoteGrossPricing, splitGrossPrice } from '../domain/gross-pricing.js';
import { loadGrossPricingPolicy, pricingPolicyEnvFields } from '../gross-pricing-policy.js';
import { grossPricingRoutes } from '../http/gross-pricing.routes.js';

test('monitor aplica piso sobre o bruto, arredonda para o professor e deixa o restante à plataforma', () => {
  const suggested = quoteGrossPricing({ type: 'MONITOR' });
  assert.equal(suggested.monthly.saleCents, 5980);
  assert.equal(suggested.annual.saleCents, 57408);
  assert.equal(suggested.monthly.platformCents, 2990);
  assert.equal(suggested.annual.platformCents, 28704);
  for (const priceCents of [0, -1, 5979]) {
    assert.equal(quoteGrossPricing({ type: 'MONITOR', priceCents }).isValid, false);
  }
  assert.deepEqual(splitGrossPrice(5981, 50), { teacherCents: 2991, platformCents: 2990 });
});

test('mínimo mensal atende os dois períodos para porcentagens de até quatro casas', () => {
  for (const percentage of [0, 37.5, 40, 50, 63.1234, 90.9876, 99.997]) {
    const quote = quoteGrossPricing({ type: 'MONITOR', monitorTeacherPercentage: percentage });
    const min = quote.monthly.minimumSaleCents;
    assert.ok(min);
    assert.equal(quoteGrossPricing({ type: 'MONITOR', priceCents: min, monitorTeacherPercentage: percentage }).isValid, true);
    assert.equal(quoteGrossPricing({ type: 'MONITOR', priceCents: min - 1, monitorTeacherPercentage: percentage }).isValid, false);
  }
  assert.deepEqual(splitGrossPrice(10001, '50.0050'), { teacherCents: 5001, platformCents: 5000 });
  assert.equal(quoteGrossPricing({ type: 'MONITOR', monitorTeacherPercentage: 100 }).monthly.minimumSaleCents, null);
  assert.equal(quoteGrossPricing({ type: 'MONITOR', priceCents: 1000, monitorTeacherPercentage: 100 }).isValid, false);
});

test('aplica os pisos aprovados sem variáveis e calcula os repasses dos três produtos', () => {
  const proposed = loadGrossPricingPolicy({});
  const course = quoteGrossPricing({ type: 'COURSE' }, proposed);
  assert.equal(course.monthly.saleCents, 26634);
  assert.equal(course.annual.saleCents, 255680);
  assert.equal(course.monthly.teacherCents, 18644);
  assert.equal(course.monthly.platformCents, 7990);
  assert.equal(course.annual.teacherCents, 178976);
  assert.equal(course.annual.platformCents, 76704);
  assert.equal(course.annual.platformFloorCents, 76704);
  const combo = quoteGrossPricing({ type: 'COMBO' }, proposed);
  assert.equal(combo.monthly.saleCents, 29624);
  assert.equal(combo.annual.saleCents, 284384);
  assert.equal(combo.annual.monitorPlatformCents, 28704);
  assert.equal(combo.annual.platformFloorCents, 95904);
  assert.equal(combo.monthly.teacherCents, 18644);
  assert.equal(combo.monthly.platformCents, 10980);
  assert.equal(combo.annual.teacherCents, 178976);
  assert.equal(combo.annual.platformCents, 105408);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 255680 }, { ...proposed, comboFloor: { annual: 105409 } }).isValid, false);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 240000, monitorPriceCents: 12000 }, proposed).isValid, false);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 1000000, monitorPriceCents: 500 }, proposed).isValid, false);
  const unset = quoteGrossPricing({ type: 'COURSE' });
  assert.equal(unset.annual.suggestedSaleCents, null);
  assert.equal(unset.annual.policyConfigured, false);
});

test('meta de combo é independente dos avulsos, preço efetivo e piso', () => {
  const baseline = loadGrossPricingPolicy({});
  const policy = loadGrossPricingPolicy({ PRICING_COMBO_SUGGESTION_ANNUAL_CENTS: 300000 });
  for (const type of ['MONITOR', 'COURSE'] as const) {
    assert.deepEqual(quoteGrossPricing({ type }, policy), quoteGrossPricing({ type }, baseline));
  }
  const quote = quoteGrossPricing({ type: 'COMBO' }, policy);
  assert.equal(quote.annual.saleCents, 284384);
  assert.equal(quote.annual.suggestedSaleCents, 300000);
  assert.equal(quote.annual.platformFloorCents, 95904);
  assert.equal(quote.isValid, true);
});

test('configuração não pode reduzir os pisos originais e uma sugestão baixa não os contorna', () => {
  assert.equal(pricingPolicyEnvFields.PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('7989').success, false);
  assert.equal(pricingPolicyEnvFields.PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('9989').success, false);
  assert.equal(pricingPolicyEnvFields.PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('7990').success, true);
  assert.equal(pricingPolicyEnvFields.PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('9991').success, true);
  const policy = loadGrossPricingPolicy({ PRICING_COURSE_SUGGESTION_ANNUAL_CENTS: 80000 });
  const quote = quoteGrossPricing({ type: 'COURSE' }, policy);
  assert.equal(quote.annual.platformCents, 76704);
  assert.equal(quoteGrossPricing({ type: 'COURSE', priceCents: 80000 }, policy).isValid, false);
});

test('com 40% de plataforma, a menor mensalidade que também passa no anual é R$ 74,75', () => {
  const below = quoteGrossPricing({ type: 'MONITOR', priceCents: 7474, monitorTeacherPercentage: 60 });
  assert.equal(below.monthly.platformCents, 2990);
  assert.equal(below.annual.platformCents, 28700);
  assert.equal(below.monthly.minimumSaleCents, 7475);
  assert.equal(below.isValid, false);
  const accepted = quoteGrossPricing({ type: 'MONITOR', priceCents: 7475, monitorTeacherPercentage: 60 });
  assert.equal(accepted.annual.saleCents, 71760);
  assert.equal(accepted.annual.platformCents, 28704);
  assert.equal(accepted.isValid, true);
});

test('cotação HTTP usa percentual da conta autenticada e rejeita valores ou percentuais do cliente', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(grossPricingRoutes, {
    prefix: '/pricing',
    auth: async (request: FastifyRequest) => {
      request.user = { id: 'teacher-test', role: 'teacher', emailVerified: true };
    },
    findTeacher: async (id: string) => {
      assert.equal(id, 'teacher-test');
      return { teacherPercentage: '40.0000' };
    },
  });
  const response = await app.inject('/pricing/quote?type=MONITOR&priceCents=5000');
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().data.monitorTeacherPercentage, 40);
  assert.equal(response.json().data.monthly.platformCents, 3000);
  assert.equal(response.json().data.isValid, true);
  for (const query of ['type=MONITOR&priceCents=1.5', 'type=MONITOR&priceCents=100000001', 'type=MONITOR&monitorTeacherPercentage=0', 'type=COURSE&monitorPriceCents=5000']) {
    assert.equal((await app.inject('/pricing/quote?' + query)).statusCode, 422);
  }
  const maxCatalog = await app.inject('/pricing/quote?type=MONITOR&priceCents=100000000');
  assert.equal(maxCatalog.statusCode, 200);
  assert.equal(maxCatalog.json().data.annual.saleCents, 960000000);
  assert.equal(maxCatalog.json().data.isValid, true);
  for (const [type, annualFloor] of [['MONITOR', 28704], ['COURSE', 76704], ['COMBO', 95904]] as const) {
    const quote = await app.inject('/pricing/quote?type=' + type);
    assert.equal(quote.statusCode, 200);
    assert.equal(quote.json().data.annual.platformFloorCents, annualFloor);
  }
  const invalidFloor = await app.inject('/pricing/quote?type=MONITOR&priceCents=4500');
  assert.equal(invalidFloor.statusCode, 200);
  assert.equal(invalidFloor.json().data.isValid, false);
});

test('teto de entrada x valores derivados: 100.000.000 vale, 100.000.001 é recusado como fora do catálogo, e derivados cabem no armazenamento', () => {
  const max = quoteGrossPricing({ type: 'MONITOR', priceCents: MAX_CATALOG_PRICE_CENTS, monitorTeacherPercentage: 60 });
  assert.equal(max.annual.saleCents, 960_000_000);
  assert.equal(max.isValid, true);
  for (const input of [
    { type: 'MONITOR' as const, priceCents: MAX_CATALOG_PRICE_CENTS + 1 },
    { type: 'COURSE' as const, priceCents: MAX_CATALOG_PRICE_CENTS + 1 },
    { type: 'COMBO' as const, priceCents: 80_000, monitorPriceCents: MAX_CATALOG_PRICE_CENTS + 1 },
  ]) {
    assert.throws(() => quoteGrossPricing(input), (error: unknown) => error instanceof CatalogPriceOutOfRangeError && error.code === 'CATALOG_PRICE_OUT_OF_RANGE');
  }
  assert.throws(() => monitorCheckoutAmountCents(MAX_CATALOG_PRICE_CENTS + 1, 50, 'ANNUAL'), { code: 'CATALOG_PRICE_OUT_OF_RANGE' });
  // Pior caso do combo: curso no teto + parcela anual da plataforma com monitor no teto e professor 0%.
  const combo = quoteGrossPricing({ type: 'COMBO', priceCents: MAX_CATALOG_PRICE_CENTS, monitorPriceCents: MAX_CATALOG_PRICE_CENTS, monitorTeacherPercentage: 0 }, { courseFloor: { annual: 76704 }, comboFloor: { annual: 95904 } });
  assert.equal(combo.annual.saleCents, 1_060_000_000);
  assert.ok(combo.annual.saleCents! <= MAX_STORABLE_AMOUNT_CENTS);
});

test('com 40% de plataforma, o checkout anual recusa 74,74 e aceita 74,75 (71.760 centavos)', () => {
  assert.throws(() => monitorCheckoutAmountCents(7474, 60, 'ANNUAL'), { code: 'PRICE_BELOW_PLATFORM_FLOOR' });
  assert.throws(() => monitorCheckoutAmountCents(7474, 60, 'MONTHLY'), { code: 'PRICE_BELOW_PLATFORM_FLOOR' });
  assert.equal(monitorCheckoutAmountCents(7475, 60, 'ANNUAL'), 71_760);
  assert.equal(monitorCheckoutAmountCents(7475, 60, 'MONTHLY'), 7475);
});
