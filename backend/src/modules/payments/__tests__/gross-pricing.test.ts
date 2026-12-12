import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify, { type FastifyRequest } from 'fastify';
import { createErrorHandler } from '../../../core/errors/error-handler.js';
import { quoteGrossPricing, splitGrossPrice } from '../domain/gross-pricing.js';
import { loadGrossPricingPolicy } from '../gross-pricing-policy.js';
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

test('simula curso e combo com política injetada sem fixar parâmetros antigos em runtime', () => {
  const proposed = loadGrossPricingPolicy({
    PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS: 7990,
    PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS: 9990,
  });
  const course = quoteGrossPricing({ type: 'COURSE' }, proposed);
  assert.equal(course.monthly.saleCents, 26634);
  assert.equal(course.annual.saleCents, 255680);
  assert.equal(course.annual.platformCents, 76704);
  assert.equal(course.annual.platformFloorCents, 76704);
  const combo = quoteGrossPricing({ type: 'COMBO' }, proposed);
  assert.equal(combo.monthly.saleCents, 29624);
  assert.equal(combo.annual.saleCents, 284384);
  assert.equal(combo.annual.monitorPlatformCents, 28704);
  assert.equal(combo.annual.platformFloorCents, 95904);
  assert.equal(combo.annual.platformCents, 105408);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 255680 }, { ...proposed, comboFloor: { annual: 105409 } }).isValid, false);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 240000, monitorPriceCents: 12000 }, proposed).isValid, false);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 1000000, monitorPriceCents: 500 }, proposed).isValid, false);
  const unset = quoteGrossPricing({ type: 'COURSE' });
  assert.equal(unset.annual.suggestedSaleCents, null);
  assert.equal(unset.annual.policyConfigured, false);
});

test('meta de oferta e pisos são independentes do valor efetivamente somado', () => {
  const policy = loadGrossPricingPolicy({
    PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS: 2500,
    PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS: 4800,
    PRICING_COURSE_SUGGESTION_ANNUAL_CENTS: 80000,
    PRICING_COMBO_SUGGESTION_ANNUAL_CENTS: 119900,
  });
  const quote = quoteGrossPricing({ type: 'COMBO' }, policy);
  assert.equal(quote.annual.saleCents, 108704);
  assert.equal(quote.annual.suggestedSaleCents, 119900);
  assert.equal(quote.annual.platformFloorCents, 46080);
  assert.equal(quote.isValid, true);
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
  for (const query of ['type=MONITOR&priceCents=1.5', 'type=MONITOR&monitorTeacherPercentage=0', 'type=COURSE&monitorPriceCents=5000']) {
    assert.equal((await app.inject('/pricing/quote?' + query)).statusCode, 422);
  }
  const invalidFloor = await app.inject('/pricing/quote?type=MONITOR&priceCents=4500');
  assert.equal(invalidFloor.statusCode, 200);
  assert.equal(invalidFloor.json().data.isValid, false);
});
