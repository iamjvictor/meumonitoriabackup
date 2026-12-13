/**
 * Preço do checkout de curso/combo. Fonte única: quoteGrossPricing (pisos da plataforma, 70% professor no curso, plano anual com desconto).
 * O valor cobrado SEMPRE é recalculado no servidor a partir do catálogo; o cliente nunca informa preço.
 */
import { quoteGrossPricing, requireGrossPrice, type PricingPolicy } from '../../payments/domain/gross-pricing.js';

export type PurchaseKind = 'COURSE' | 'COMBO';
export type PurchaseInterval = 'MONTHLY' | 'ANNUAL';

export interface CoursePricingInput {
  kind: PurchaseKind;
  interval: PurchaseInterval;
  /** VideoCourse.priceCents (preço anual do curso). */
  coursePriceCents: number;
  comboExtraAnnualCents?: number | null;
  /** Obrigatório no combo: preço mensal e % do professor do monitor. */
  monitor?: { priceCents: number; teacherPercentage: number | string } | null;
  policy: PricingPolicy;
}

export interface PurchaseQuote { grossCents: number; teacherCents: number; platformCents: number; splitPercentage: string; serviceMonths: number }

export function quoteCoursePurchase(input: CoursePricingInput): PurchaseQuote {
  if (input.kind === 'COMBO' && !input.monitor) throw new Error('COMBO_REQUIRES_MONITOR');
  const quote = requireGrossPrice(quoteGrossPricing({
    type: input.kind,
    priceCents: input.coursePriceCents,
    ...(input.kind === 'COMBO' ? { monitorPriceCents: input.monitor!.priceCents, monitorTeacherPercentage: input.monitor!.teacherPercentage, comboExtraCents: input.comboExtraAnnualCents ?? null } : {}),
  }, input.policy));
  const period = input.interval === 'ANNUAL' ? quote.annual : quote.monthly;
  if (period.saleCents === null || period.teacherCents === null || period.platformCents === null) throw new Error('PURCHASE_PRICE_UNAVAILABLE');
  // Split do Asaas em % da cobrança: parte do professor do curso sobre o valor bruto (4 casas).
  const splitPercentage = (Math.floor((period.teacherCents * 1_000_000) / period.saleCents) / 10_000).toFixed(4); // truncado: o professor nunca recebe mais que teacherCents
  return { grossCents: period.saleCents, teacherCents: period.teacherCents, platformCents: period.platformCents, splitPercentage, serviceMonths: input.interval === 'ANNUAL' ? 12 : 1 };
}
