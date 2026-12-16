/**
 * Preço do checkout de curso/combo. Fonte única: tabela de preços padrão (standard-pricing.ts).
 * O valor cobrado e o split SEMPRE saem da tabela; nem o cliente nem o preço gravado no produto (espelho) influenciam.
 */
import { standardPrice } from '../../payments/domain/standard-pricing.js';

export type PurchaseKind = 'COURSE' | 'COMBO';
export type PurchaseInterval = 'MONTHLY' | 'ANNUAL';

export interface CoursePricingInput {
  kind: PurchaseKind;
  interval: PurchaseInterval;
}

export interface PurchaseQuote { grossCents: number; teacherCents: number; platformCents: number; splitPercentage: string; serviceMonths: number }

export function quoteCoursePurchase(input: CoursePricingInput): PurchaseQuote {
  const { grossCents, teacherCents, platformCents, splitPercentage, serviceMonths } = standardPrice(input.kind, input.interval);
  return { grossCents, teacherCents, platformCents, splitPercentage, serviceMonths };
}
