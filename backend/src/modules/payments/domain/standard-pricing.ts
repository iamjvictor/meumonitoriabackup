/**
 * Tabela de preços padrão — ÚNICA fonte de verdade dos valores cobrados (em centavos).
 * O professor não define preço: monitor, curso e combo usam esta tabela, para todos os professores.
 * O valor gravado no produto (monitors.price_cents / video_courses.price_cents) é só um espelho para vitrine e painel;
 * checkout e split no Asaas leem sempre daqui.
 */
export type StandardProduct = 'MONITOR' | 'COURSE' | 'COMBO';
export type StandardInterval = 'MONTHLY' | 'ANNUAL';

type PeriodPrice = { totalCents: number; teacherCents: number; platformCents: number };
type AnnualPrice = PeriodPrice & { installmentCents: number };
type ProductPrice = { monthly: PeriodPrice; annual: AnnualPrice };

export const STANDARD_PRICING: Readonly<Record<StandardProduct, ProductPrice>> = Object.freeze({
  // Monitor 50/50
  MONITOR: {
    monthly: { totalCents: 5990, teacherCents: 2995, platformCents: 2995 },
    annual: { totalCents: 57504, teacherCents: 28752, platformCents: 28752, installmentCents: 4792 },
  },
  // Curso 70/30
  COURSE: {
    monthly: { totalCents: 8990, teacherCents: 6293, platformCents: 2697 },
    annual: { totalCents: 86304, teacherCents: 60413, platformCents: 25891, installmentCents: 7192 },
  },
  // Combo (curso + monitor): a divisão anual mantém a proporção da mensal
  COMBO: {
    monthly: { totalCents: 14990, teacherCents: 9293, platformCents: 5697 },
    annual: { totalCents: 119880, teacherCents: 74319, platformCents: 45561, installmentCents: 9990 },
  },
});

export type StandardQuote = {
  product: StandardProduct;
  interval: StandardInterval;
  grossCents: number;
  teacherCents: number;
  platformCents: number;
  /** Parte do professor em % da cobrança (4 casas, truncada: o professor nunca recebe mais que teacherCents). */
  splitPercentage: string;
  serviceMonths: 1 | 12;
  installmentCents: number | null;
};

export function standardPrice(product: StandardProduct, interval: StandardInterval): StandardQuote {
  const price = STANDARD_PRICING[product][interval === 'ANNUAL' ? 'annual' : 'monthly'];
  return {
    product,
    interval,
    grossCents: price.totalCents,
    teacherCents: price.teacherCents,
    platformCents: price.platformCents,
    splitPercentage: (Math.floor((price.teacherCents * 1_000_000) / price.totalCents) / 10_000).toFixed(4),
    serviceMonths: interval === 'ANNUAL' ? 12 : 1,
    installmentCents: 'installmentCents' in price ? price.installmentCents : null,
  };
}

/** Preço mensal gravado (espelho) em monitors.price_cents. */
export const STANDARD_MONITOR_MONTHLY_CENTS = STANDARD_PRICING.MONITOR.monthly.totalCents;
/** Preço anual gravado (espelho) em video_courses.price_cents (o curso guarda o anual). */
export const STANDARD_COURSE_ANNUAL_CENTS = STANDARD_PRICING.COURSE.annual.totalCents;
/** Percentual do professor no monitor (split do Asaas e snapshots). */
export const STANDARD_MONITOR_TEACHER_PERCENTAGE = '50.0000';

/** Garante a coerência da tabela na carga do módulo: professor + plataforma = total; parcela × 12 = total anual. */
for (const [product, price] of Object.entries(STANDARD_PRICING)) {
  for (const [period, p] of Object.entries(price) as Array<[string, PeriodPrice & { installmentCents?: number }]>) {
    if (p.teacherCents + p.platformCents !== p.totalCents) throw new Error(`STANDARD_PRICING_INCONSISTENT:${product}:${period}`);
    if (p.installmentCents !== undefined && p.installmentCents * 12 !== p.totalCents) throw new Error(`STANDARD_PRICING_INSTALLMENT:${product}`);
  }
}

/** Contrato público da tabela (GET /api/v1/pricing/standard). */
export function standardPricingPublic() {
  const view = (product: StandardProduct) => ({
    monthly: standardPrice(product, 'MONTHLY'),
    annual: standardPrice(product, 'ANNUAL'),
  });
  return { monitor: view('MONITOR'), course: view('COURSE'), combo: view('COMBO') };
}
