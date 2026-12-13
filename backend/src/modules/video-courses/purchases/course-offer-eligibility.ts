/**
 * Elegibilidade de uma oferta de curso (curso ou combo, mensal ou anual): ÚNICA regra, usada pela vitrine e pelo checkout.
 * Combo exige monitor do mesmo professor E acréscimo próprio cadastrado (>= 0); depois, cotação válida (piso da plataforma etc.).
 */
import type { PricingPolicy } from '../../payments/domain/gross-pricing.js';
import { quoteCoursePurchase, type PurchaseInterval, type PurchaseKind, type PurchaseQuote } from './course-purchase.pricing.js';

export type OfferCourse = {
  priceCents: number;
  /** null/ausente = sem combo próprio. */
  comboExtraAnnualCents?: number | null;
  /** Quando informado nos dois lados, o monitor tem de ser do mesmo professor. */
  teacherId?: string;
  monitor?: { priceCents?: number; teacherPercentage?: { toString(): string } | number | string; teacherId?: string } | null;
};

export type OfferEligibility =
  | { eligible: true; quote: PurchaseQuote }
  | { eligible: false; reason: 'COMBO_UNAVAILABLE' }
  | { eligible: false; reason: 'PRICE_UNAVAILABLE'; error: unknown };

/** Acréscimo anual do combo: inteiro >= 0 (0 = combo pelo preço do curso); null = sem combo. */
export function resolveComboExtraAnnualCents(course: Pick<OfferCourse, 'comboExtraAnnualCents'>): number | null {
  const extra = course.comboExtraAnnualCents;
  return Number.isInteger(extra) && (extra as number) >= 0 ? (extra as number) : null;
}

/** O combo existe para este curso? (monitor do mesmo professor, com preço e %, e acréscimo cadastrado). */
export function isComboOfferable(course: OfferCourse): boolean {
  const monitor = course.monitor;
  if (!monitor || monitor.priceCents === undefined || monitor.teacherPercentage === undefined) return false;
  if (course.teacherId !== undefined && monitor.teacherId !== undefined && monitor.teacherId !== course.teacherId) return false;
  return resolveComboExtraAnnualCents(course) !== null;
}

export function evaluateCourseOffer(course: OfferCourse, kind: PurchaseKind, interval: PurchaseInterval, policy: PricingPolicy): OfferEligibility {
  if (kind === 'COMBO' && !isComboOfferable(course)) return { eligible: false, reason: 'COMBO_UNAVAILABLE' };
  try {
    const quote = quoteCoursePurchase({
      kind, interval, coursePriceCents: course.priceCents, comboExtraAnnualCents: course.comboExtraAnnualCents ?? null,
      monitor: kind === 'COMBO' ? { priceCents: course.monitor!.priceCents!, teacherPercentage: course.monitor!.teacherPercentage!.toString() } : null,
      policy,
    });
    return { eligible: true, quote };
  } catch (error) {
    return { eligible: false, reason: 'PRICE_UNAVAILABLE', error };
  }
}
