import { calculateAnnualPriceCents } from './annual-plan-price.js';

export const MAX_CATALOG_PRICE_CENTS = 100_000_000;
// Monetary snapshots and sponsored batch totals use PostgreSQL integer columns.
export const MAX_STORABLE_AMOUNT_CENTS = 2_147_483_647;
export const DEFAULT_MONITOR_TEACHER_PERCENTAGE = 50;
export const COURSE_TEACHER_PERCENTAGE = 70;
const PERCENT_SCALE = 1_000_000;
const HALF = PERCENT_SCALE / 2;
const DEFAULT_MONITOR_FLOOR = { monthly: 2990, annual: 28704 };

export type PricingProduct = 'MONITOR' | 'COURSE' | 'COMBO';
type Period = 'monthly' | 'annual';
type PeriodAmounts = Partial<Record<Period, number>>;
export type PricingPolicy = {
  courseFloor?: PeriodAmounts;
  comboFloor?: PeriodAmounts;
  courseSuggestion?: PeriodAmounts;
  comboSuggestion?: PeriodAmounts;
};

/** Base comum dos erros de preço de catálogo, para os controladores mapearem num único ponto. */
export abstract class CatalogPricingError extends Error {
  abstract readonly code: 'PRICE_BELOW_PLATFORM_FLOOR' | 'CATALOG_PRICE_OUT_OF_RANGE' | 'COMBO_MONITOR_PRICE_BELOW_FLOOR';
}

export class PriceBelowPlatformFloorError extends CatalogPricingError {
  readonly code = 'PRICE_BELOW_PLATFORM_FLOOR';
  constructor(readonly quote: PricingQuote) {
    super(`O preço está abaixo do mínimo para a parte da plataforma. ${formatMinimum(quote)}`.trim());
  }
}

/**
 * O combo soma o curso com a parte da plataforma no monitor; se o próprio monitor do professor está abaixo do
 * piso mensal, nenhum acréscimo de combo resolve. A mensagem aponta o monitor, não o preço do curso.
 */
export class ComboMonitorBelowFloorError extends CatalogPricingError {
  readonly code = 'COMBO_MONITOR_PRICE_BELOW_FLOOR';
  readonly monitorPriceCents: number;
  readonly minimumMonthlyCents: number | null;
  constructor(monitorQuote: PricingQuote) {
    const monitorPriceCents = monitorQuote.monthly.saleCents ?? 0;
    const minimum = monitorQuote.monthly.minimumSaleCents;
    const brl = (cents: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
    super(`O combo exige que o monitor do professor tenha preço mensal de pelo menos ${minimum === null ? 'o piso da plataforma' : brl(minimum)}. O monitor vinculado está em ${brl(monitorPriceCents)}/mês. Aumente o preço do monitor antes de definir o combo.`);
    this.monitorPriceCents = monitorPriceCents;
    this.minimumMonthlyCents = minimum;
  }
}

function formatMinimum(quote: PricingQuote) {
  const period = quote.type === 'MONITOR' ? quote.monthly : quote.annual;
  const minimum = period.minimumSaleCents;
  if (minimum === null) return 'Confira o percentual da parceria e os preços dos itens.';
  const price = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(minimum / 100);
  return `Preço mínimo ${quote.type === 'MONITOR' ? 'mensal' : 'anual'} de ${price}.`;
}

function teacherUnits(value: number | string) {
  const percent = Number(value);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw new Error('INVALID_TEACHER_PERCENTAGE');
  return Math.round(percent * 10_000);
}

export function splitGrossPrice(saleCents: number, teacherPercentage: number | string) {
  const units = teacherUnits(teacherPercentage);
  if (!Number.isSafeInteger(saleCents) || saleCents < 0 || saleCents > MAX_STORABLE_AMOUNT_CENTS) {
    throw new Error('INVALID_CATALOG_PRICE');
  }
  const teacherCents = Math.floor((saleCents * units + HALF) / PERCENT_SCALE);
  return { teacherCents, platformCents: saleCents - teacherCents };
}

function minimumGross(platformFloorCents: number | null, units: number, suggested = false): number | null {
  if (platformFloorCents === null || units === PERCENT_SCALE) return null;
  const numerator = platformFloorCents * PERCENT_SCALE - (suggested ? 0 : HALF - 1);
  return Math.max(1, Math.ceil(numerator / (PERCENT_SCALE - units)));
}

function underCap(amount: number | null, cap: number) {
  return amount !== null && amount <= cap ? amount : null;
}

function catalogPrice(value: number | null) {
  return value !== null && Number.isInteger(value) && value > 0 && value <= MAX_CATALOG_PRICE_CENTS ? value : null;
}

/**
 * Teto de ENTRADA: 100.000.000 centavos no preço mensal do monitor e no preço anual do curso.
 * Valores derivados podem passar disso (anual do monitor até 960.000.000; combo anual até
 * 100.000.000 + parcela anual da plataforma no monitor) e continuam abaixo de MAX_STORABLE_AMOUNT_CENTS.
 * Um preço legado acima do teto é recusado com CATALOG_PRICE_OUT_OF_RANGE, nunca com erro de piso.
 */
export class CatalogPriceOutOfRangeError extends CatalogPricingError {
  readonly code = 'CATALOG_PRICE_OUT_OF_RANGE';
  constructor() {
    super('O preço cadastrado ultrapassa o limite de catálogo de R$ 1.000.000,00. Atualize o preço antes de vender.');
  }
}

function assertCatalogInput(value: number | undefined) {
  if (value !== undefined && Number.isInteger(value) && value > MAX_CATALOG_PRICE_CENTS) throw new CatalogPriceOutOfRangeError();
}

function toMonthlyEquivalent(annualCents: number) {
  return Math.ceil(annualCents * 5 / 48);
}

export type PricePeriodQuote = {
  saleCents: number | null;
  teacherCents: number | null;
  platformCents: number | null;
  platformFloorCents: number | null;
  minimumSaleCents: number | null;
  suggestedSaleCents: number | null;
  policyConfigured: boolean;
  isValid: boolean;
  monitorPlatformCents?: number | null;
  /** Acréscimo próprio do combo sobre o curso (só no combo com preço próprio). */
  comboExtraCents?: number | null;
};

export type PricingQuote = {
  type: PricingProduct;
  monitorTeacherPercentage: number;
  courseTeacherPercentage: number;
  monthly: PricePeriodQuote;
  annual: PricePeriodQuote;
  isValid: boolean;
};

function periodQuote(sale: number | null, percentage: number, floor: number | null, minimum: number | null, suggestion: number | null): PricePeriodQuote {
  const split = sale === null ? { teacherCents: null, platformCents: null } : splitGrossPrice(sale, percentage);
  return {
    saleCents: sale, ...split, platformFloorCents: floor, minimumSaleCents: minimum, suggestedSaleCents: suggestion,
    policyConfigured: floor !== null,
    isValid: sale !== null && sale > 0 && (floor === null || (split.platformCents !== null && split.platformCents >= floor)),
  };
}

export function quoteGrossPricing(input: {
  type: PricingProduct;
  monitorTeacherPercentage?: number | string;
  priceCents?: number;
  monitorPriceCents?: number;
  /** Combo com preço próprio: venda = curso + acréscimo anual, acréscimo dividido 50/50. Ausente/null = fórmula curso + parcela da plataforma no monitor. */
  comboExtraCents?: number | null;
}, policy: PricingPolicy = {}): PricingQuote {
  assertCatalogInput(input.priceCents);
  assertCatalogInput(input.monitorPriceCents);
  if (input.comboExtraCents !== undefined && input.comboExtraCents !== null
    && (!Number.isSafeInteger(input.comboExtraCents) || input.comboExtraCents < 0)) throw new Error('INVALID_COMBO_EXTRA');
  assertCatalogInput(input.comboExtraCents ?? undefined);
  const monitorUnits = teacherUnits(input.monitorTeacherPercentage ?? DEFAULT_MONITOR_TEACHER_PERCENTAGE);
  const monitorTeacherPercentage = monitorUnits / 10_000;
  const courseTeacherPercentage = COURSE_TEACHER_PERCENTAGE;
  const common = { type: input.type, monitorTeacherPercentage, courseTeacherPercentage };
  const monthlyMonitorFloor = DEFAULT_MONITOR_FLOOR.monthly;
  const annualMonitorFloor = DEFAULT_MONITOR_FLOOR.annual;
  const minimumAnnualMonitor = underCap(minimumGross(annualMonitorFloor, monitorUnits), calculateAnnualPriceCents(MAX_CATALOG_PRICE_CENTS));
  const monthlyMonitorMinimum = minimumGross(monthlyMonitorFloor, monitorUnits);
  const minimumMonthlyMonitor = minimumAnnualMonitor === null || monthlyMonitorMinimum === null ? null : underCap(
    Math.max(monthlyMonitorMinimum, Math.ceil((5 * minimumAnnualMonitor - 2) / 48)),
    MAX_CATALOG_PRICE_CENTS,
  );
  const rawMonitorSuggestion = minimumGross(monthlyMonitorFloor, monitorUnits, true);
  const monitorSuggestion = rawMonitorSuggestion === null || minimumMonthlyMonitor === null ? null
    : underCap(Math.max(rawMonitorSuggestion, minimumMonthlyMonitor), MAX_CATALOG_PRICE_CENTS);
  const monitorMonthlySale = catalogPrice((input.type === 'MONITOR' ? input.priceCents : input.monitorPriceCents) ?? monitorSuggestion);
  const monitorMonthly = periodQuote(monitorMonthlySale, monitorTeacherPercentage, monthlyMonitorFloor, minimumMonthlyMonitor, monitorSuggestion);
  const monitorAnnual = periodQuote(
    monitorMonthlySale === null ? null : calculateAnnualPriceCents(monitorMonthlySale),
    monitorTeacherPercentage, annualMonitorFloor, minimumAnnualMonitor,
    monitorSuggestion === null ? null : calculateAnnualPriceCents(monitorSuggestion),
  );
  if (input.type === 'MONITOR') return { ...common, monthly: monitorMonthly, annual: monitorAnnual, isValid: monitorMonthly.isValid && monitorAnnual.isValid };

  const courseAnnualFloor = policy.courseFloor?.annual ?? null;
  const courseMonthlyFloor = policy.courseFloor?.monthly ?? null;
  const courseUnits = teacherUnits(courseTeacherPercentage);
  const courseMinimum = (floor: number | null) => underCap(minimumGross(floor, courseUnits), MAX_CATALOG_PRICE_CENTS);
  const annualCourseMinimum = courseMinimum(courseAnnualFloor);
  const suggestedAnnualCourse = policy.courseSuggestion?.annual;
  const annualCourseSuggestion = courseAnnualFloor !== null && annualCourseMinimum === null
    ? null
    : suggestedAnnualCourse === undefined
      ? underCap(minimumGross(courseAnnualFloor, courseUnits, true), MAX_CATALOG_PRICE_CENTS)
      : Math.max(suggestedAnnualCourse, annualCourseMinimum ?? 1);
  const monthlyCourseSuggestion = suggestedAnnualCourse !== undefined && annualCourseSuggestion !== null
    ? toMonthlyEquivalent(annualCourseSuggestion)
    : policy.courseSuggestion?.monthly
    ?? underCap(minimumGross(courseMonthlyFloor, courseUnits, true), MAX_CATALOG_PRICE_CENTS)
    ?? (annualCourseSuggestion === null ? null : toMonthlyEquivalent(annualCourseSuggestion));
  const annualCourseSale = catalogPrice(input.priceCents ?? annualCourseSuggestion);
  const monthlyCourseSale = input.priceCents === undefined ? monthlyCourseSuggestion
    : annualCourseSale === null ? null : toMonthlyEquivalent(annualCourseSale);
  const courseMonthly = periodQuote(monthlyCourseSale, courseTeacherPercentage, courseMonthlyFloor, courseMinimum(courseMonthlyFloor), monthlyCourseSuggestion);
  const courseAnnual = periodQuote(annualCourseSale, courseTeacherPercentage, courseAnnualFloor, annualCourseMinimum, annualCourseSuggestion);
  if (input.type === 'COURSE') return { ...common, monthly: courseMonthly, annual: courseAnnual, isValid: courseAnnual.isValid };

  function combine(period: Period, course: PricePeriodQuote, monitor: PricePeriodQuote): PricePeriodQuote {
    const floor = policy.comboFloor?.[period] ?? null;
    const monitorPlatformCents = monitor.platformCents;
    const sum = (a: number | null, b: number | null) => a === null || b === null ? null : a + b;
    const platform = sum(course.platformCents, monitorPlatformCents);
    const minimumCourse = monitorPlatformCents === null ? null
      : underCap(minimumGross(floor === null && course.platformFloorCents === null ? null
        : Math.max(course.platformFloorCents ?? 0, (floor ?? 0) - monitorPlatformCents), courseUnits), MAX_CATALOG_PRICE_CENTS);
    const minimum = monitor.isValid ? sum(minimumCourse, monitorPlatformCents) : null;
    const componentSuggestion = sum(course.suggestedSaleCents, monitorPlatformCents);
    const configuredSuggestion = policy.comboSuggestion?.[period] ?? null;
    const suggestion = configuredSuggestion === null && componentSuggestion === null ? null
      : Math.max(configuredSuggestion ?? 0, componentSuggestion ?? 0, minimum ?? 0);
    return {
      saleCents: sum(course.saleCents, monitorPlatformCents), teacherCents: course.teacherCents, platformCents: platform,
      platformFloorCents: floor, minimumSaleCents: minimum,
      suggestedSaleCents: suggestion, monitorPlatformCents,
      policyConfigured: floor !== null, isValid: monitor.isValid && course.isValid && (floor === null || (platform !== null && platform >= floor)),
    };
  }
  function combineOwnPrice(period: Period, course: PricePeriodQuote, monitor: PricePeriodQuote, extra: number): PricePeriodQuote {
    const floor = policy.comboFloor?.[period] ?? null;
    const extraTeacher = Math.round(extra / 2);
    const extraPlatform = extra - extraTeacher;
    const sale = course.saleCents === null ? null : course.saleCents + extra;
    const teacher = course.teacherCents === null ? null : course.teacherCents + extraTeacher;
    const platform = course.platformCents === null ? null : course.platformCents + extraPlatform;
    // Menor venda (curso atual + acréscimo) cuja parte da plataforma atinge o piso: a plataforma fica com floor(extra/2).
    const missing = floor === null || course.platformCents === null ? null : Math.max(0, floor - course.platformCents);
    const minimum = missing === null || course.saleCents === null ? null : course.saleCents + 2 * missing;
    const configuredSuggestion = policy.comboSuggestion?.[period] ?? null;
    return {
      saleCents: sale, teacherCents: teacher, platformCents: platform, platformFloorCents: floor, minimumSaleCents: minimum,
      suggestedSaleCents: configuredSuggestion === null ? sale : Math.max(configuredSuggestion, minimum ?? 0),
      monitorPlatformCents: monitor.platformCents, comboExtraCents: extra,
      policyConfigured: floor !== null,
      isValid: monitor.isValid && course.isValid && sale !== null && (floor === null || (platform !== null && platform >= floor)),
    };
  }
  const ownExtra = input.comboExtraCents ?? null;
  if (ownExtra !== null) {
    const monthlyExtra = toMonthlyEquivalent(ownExtra);
    const monthly = combineOwnPrice('monthly', courseMonthly, monitorMonthly, monthlyExtra);
    const annual = combineOwnPrice('annual', courseAnnual, monitorAnnual, ownExtra);
    return { ...common, monthly, annual, isValid: monitorMonthly.isValid && annual.isValid };
  }
  const monthly = combine('monthly', courseMonthly, monitorMonthly);
  const annual = combine('annual', courseAnnual, monitorAnnual);
  return { ...common, monthly, annual, isValid: monitorMonthly.isValid && annual.isValid };
}

export function requireGrossPrice(quote: PricingQuote) {
  if (!quote.isValid) throw new PriceBelowPlatformFloorError(quote);
  return quote;
}

export function monitorCheckoutAmountCents(
  monthlyPriceCents: number,
  teacherPercentage: number | string,
  interval: 'MONTHLY' | 'ANNUAL',
): number {
  const quote = requireGrossPrice(quoteGrossPricing({
    type: 'MONITOR', priceCents: monthlyPriceCents, monitorTeacherPercentage: teacherPercentage,
  }));
  return (interval === 'ANNUAL' ? quote.annual : quote.monthly).saleCents!;
}
