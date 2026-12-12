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

test('aplica os pisos aprovados (curso 2697/25891, combo 3697/35491) sem variáveis e calcula os repasses dos três produtos', () => {
  const proposed = loadGrossPricingPolicy({});
  const course = quoteGrossPricing({ type: 'COURSE' }, proposed);
  assert.equal(course.monthly.saleCents, 8990);
  assert.equal(course.annual.saleCents, 86304);
  assert.equal(course.monthly.teacherCents, 6293);
  assert.equal(course.monthly.platformCents, 2697);
  assert.equal(course.annual.teacherCents, 60413);
  assert.equal(course.annual.platformCents, 25891);
  assert.equal(course.annual.platformFloorCents, 25891);
  const combo = quoteGrossPricing({ type: 'COMBO' }, proposed);
  assert.equal(combo.monthly.saleCents, 11980);
  assert.equal(combo.annual.saleCents, 115008);
  assert.equal(combo.annual.monitorPlatformCents, 28704);
  assert.equal(combo.annual.platformFloorCents, 35491);
  assert.equal(combo.monthly.teacherCents, 6293);
  assert.equal(combo.monthly.platformCents, 5687);
  assert.equal(combo.annual.teacherCents, 60413);
  assert.equal(combo.annual.platformCents, 54595);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 86304 }, { ...proposed, comboFloor: { annual: 54596 } }).isValid, false);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 86301, monitorPriceCents: 5990 }, proposed).isValid, false);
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
  assert.equal(quote.annual.saleCents, 115008);
  assert.equal(quote.annual.suggestedSaleCents, 300000);
  assert.equal(quote.annual.platformFloorCents, 35491);
  assert.equal(quote.isValid, true);
});

test('configuração não pode reduzir os pisos originais e uma sugestão baixa não os contorna', () => {
  assert.equal(pricingPolicyEnvFields.PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('2696').success, false);
  assert.equal(pricingPolicyEnvFields.PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('3696').success, false);
  assert.equal(pricingPolicyEnvFields.PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('2697').success, true);
  assert.equal(pricingPolicyEnvFields.PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS.safeParse('3698').success, true);
  const policy = loadGrossPricingPolicy({ PRICING_COURSE_SUGGESTION_ANNUAL_CENTS: 80000 });
  const quote = quoteGrossPricing({ type: 'COURSE' }, policy);
  assert.equal(quote.annual.platformCents, 25891);
  assert.equal(quote.annual.saleCents, 86302);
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
  for (const [type, annualFloor] of [['MONITOR', 28704], ['COURSE', 25891], ['COMBO', 35491]] as const) {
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

test('rota de cotação sem variáveis devolve a política aprovada: pisos, sugestões e repasses dos três produtos', async (t) => {
  for (const key of Object.keys(pricingPolicyEnvFields)) assert.equal(process.env[key], undefined, `${key} não deve estar definida neste teste`);
  let teacherPercentage = '50.0000';
  const app = Fastify();
  t.after(() => app.close());
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(grossPricingRoutes, {
    prefix: '/pricing',
    auth: async (request: FastifyRequest) => { request.user = { id: 'teacher-test', role: 'teacher', emailVerified: true }; },
    findTeacher: async () => ({ teacherPercentage }),
  });
  const get = async (query: string) => {
    const response = await app.inject('/pricing/quote?' + query);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data;
  };
  const pick = (period: any) => [period.saleCents, period.teacherCents, period.platformCents, period.platformFloorCents, period.suggestedSaleCents];
  const monitor = await get('type=MONITOR');
  assert.deepEqual(pick(monitor.monthly), [5980, 2990, 2990, 2990, 5980]);
  assert.deepEqual(pick(monitor.annual), [57408, 28704, 28704, 28704, 57408]);
  const course = await get('type=COURSE');
  assert.equal(course.courseTeacherPercentage, 70);
  assert.deepEqual(pick(course.monthly), [8990, 6293, 2697, 2697, 8990]);
  assert.deepEqual(pick(course.annual), [86304, 60413, 25891, 25891, 86304]);
  assert.equal(course.isValid, true);
  const combo = await get('type=COMBO');
  assert.deepEqual(pick(combo.monthly), [11980, 6293, 5687, 3697, 11980]);
  assert.deepEqual(pick(combo.annual), [115008, 60413, 54595, 35491, 115008]);
  assert.equal(combo.annual.monitorPlatformCents, 28704);
  // Combo = curso + parcela da plataforma no monitor; avulsos não mudam.
  assert.equal(combo.annual.saleCents, course.annual.saleCents + monitor.annual.platformCents);
  // Sugestão do monitor acompanha o percentual real do professor.
  teacherPercentage = '60.0000';
  const monitor60 = await get('type=MONITOR');
  assert.deepEqual(pick(monitor60.monthly), [7475, 4485, 2990, 2990, 7475]);
  assert.deepEqual(pick(monitor60.annual), [71760, 43056, 28704, 28704, 71760]);
  const combo60 = await get('type=COMBO');
  assert.equal(combo60.annual.saleCents, 86304 + 28704);
  assert.equal(combo60.annual.teacherCents, 60413);
  // Curso só é vendável no anual: o mês é referência e não decide a validade.
  // Pisos aprovados: mínimo anual do curso 86.302 (plataforma 25.891 após arredondar o professor); 86.301 fica abaixo.
  const courseLow = await get('type=COURSE&priceCents=86301');
  assert.equal(courseLow.isValid, false);
  assert.equal(courseLow.annual.minimumSaleCents, 86302);
  assert.equal((await get('type=COURSE&priceCents=86302')).isValid, true);
  assert.equal((await get('type=COURSE&priceCents=86304')).isValid, true);
});

test('combo com preço próprio: curso + acréscimo dividido 50/50 (valores aprovados da Alexia)', () => {
  const noFloors = {};
  const own = quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 19200 }, noFloors);
  assert.deepEqual([own.annual.saleCents, own.annual.teacherCents, own.annual.platformCents, own.annual.comboExtraCents], [105504, 70013, 35491, 19200]);
  assert.deepEqual([own.monthly.saleCents, own.monthly.teacherCents, own.monthly.platformCents], [10990, 7293, 3697]);
  assert.equal(own.annual.monitorPlatformCents, 28752); // informativo: não entra na venda do combo próprio
  assert.equal(own.isValid, true);
  // Sem acréscimo (null/ausente) = fórmula do #32, inalterada.
  const legacy = quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50 }, noFloors);
  assert.equal(legacy.annual.saleCents, 86304 + 28752);
  assert.deepEqual(quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: null }, noFloors), legacy);
  // Acréscimo ímpar: professor arredonda meio centavo para cima, plataforma fica com o resto.
  const odd = quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 101 }, noFloors);
  assert.deepEqual([odd.annual.teacherCents! - 60413, odd.annual.platformCents! - 25891], [51, 50]);
  // Acréscimo zero = combo pelo preço do curso.
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 0 }, noFloors).annual.saleCents, 86304);
  for (const comboExtraCents of [-1, 1.5]) {
    assert.throws(() => quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, comboExtraCents }, noFloors), /INVALID_COMBO_EXTRA/);
  }
  assert.throws(() => quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, comboExtraCents: MAX_CATALOG_PRICE_CENTS + 1 }, noFloors), { code: 'CATALOG_PRICE_OUT_OF_RANGE' });
});

test('combo próprio respeita o piso do combo e informa a venda mínima', () => {
  // Pisos padrão (aprovados): o combo da Alexia passa no limite exato; um centavo abaixo na plataforma falha.
  const approved = quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 19200 }, loadGrossPricingPolicy({}));
  assert.equal(approved.annual.platformFloorCents, 35491);
  assert.equal(approved.isValid, true);
  assert.equal(quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 19198 }, loadGrossPricingPolicy({})).isValid, false);
  // Pisos propostos (curso 25891, combo 35491 anuais): os preços aprovados passam no limite exato.
  const proposed = { courseFloor: { monthly: 2697, annual: 25891 }, comboFloor: { monthly: 3697, annual: 35491 } };
  const ok = quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 19200 }, proposed);
  assert.equal(ok.isValid, true);
  assert.equal(ok.annual.minimumSaleCents, 105504);
  const below = quoteGrossPricing({ type: 'COMBO', priceCents: 86304, monitorPriceCents: 5990, monitorTeacherPercentage: 50, comboExtraCents: 19198 }, proposed);
  assert.equal(below.annual.platformCents, 35490);
  assert.equal(below.isValid, false);
  const course = quoteGrossPricing({ type: 'COURSE', priceCents: 86304 }, proposed);
  assert.equal(course.isValid, true);
  // Com o arredondamento do professor (70%), o mínimo anual do curso com o piso proposto fica em 86.302.
  const courseMinimum = course.annual.minimumSaleCents!;
  assert.ok(courseMinimum <= 86304);
  assert.equal(quoteGrossPricing({ type: 'COURSE', priceCents: courseMinimum }, proposed).isValid, true);
  assert.equal(quoteGrossPricing({ type: 'COURSE', priceCents: courseMinimum - 1 }, proposed).isValid, false);
});

test('cotação HTTP do combo aceita comboExtraCents e devolve o combo próprio (curso + acréscimo), igual ao offer-preview', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.setErrorHandler(createErrorHandler(() => undefined));
  await app.register(grossPricingRoutes, {
    prefix: '/pricing',
    auth: async (request: FastifyRequest) => { request.user = { id: 'teacher-test', role: 'teacher', emailVerified: true }; },
    findTeacher: async () => ({ teacherPercentage: '50.0000' }),
  });
  const get = async (query: string) => app.inject('/pricing/quote?' + query);
  const base = 'type=COMBO&priceCents=86304&monitorPriceCents=5990';

  const own = await get(base + '&comboExtraCents=19200');
  assert.equal(own.statusCode, 200, own.body);
  const annual = own.json().data.annual;
  assert.deepEqual(
    [annual.saleCents, annual.teacherCents, annual.platformCents, annual.platformFloorCents, annual.minimumSaleCents, annual.comboExtraCents],
    [105504, 70013, 35491, 35491, 105504, 19200],
  );
  assert.equal(own.json().data.monthly.saleCents, 10990);
  assert.equal(own.json().data.isValid, true);

  const below = await get(base + '&comboExtraCents=19199');
  assert.equal(below.statusCode, 200);
  assert.equal(below.json().data.isValid, false);
  assert.equal(below.json().data.annual.minimumSaleCents, 105504);

  const zero = await get(base + '&comboExtraCents=0');
  assert.equal(zero.statusCode, 200);
  assert.equal(zero.json().data.annual.saleCents, 86304);
  assert.equal(zero.json().data.isValid, false);

  // Sem o acréscimo, a cotação mantém a fórmula antiga (curso + parcela da plataforma no monitor).
  const legacy = await get(base);
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.json().data.annual.comboExtraCents, undefined);
  assert.notEqual(legacy.json().data.annual.saleCents, 105504);

  for (const query of [
    'type=COURSE&priceCents=86304&comboExtraCents=19200',
    'type=MONITOR&priceCents=5990&comboExtraCents=0',
    base + '&comboExtraCents=-1',
    base + '&comboExtraCents=1.5',
    base + '&comboExtraCents=100000001',
  ]) {
    assert.equal((await get(query)).statusCode, 422, query);
  }
});
