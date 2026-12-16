/**
 * Elegibilidade de uma oferta de curso (curso ou combo, mensal ou anual): ÚNICA regra, usada pela vitrine e pelo checkout.
 * Combo exige monitor do mesmo professor e a oferta de combo ligada no curso (comboEnabled). O preço vem sempre da tabela padrão.
 */
import { quoteCoursePurchase, type PurchaseInterval, type PurchaseKind, type PurchaseQuote } from './course-purchase.pricing.js';

export type OfferCourse = {
  /** Espelho do preço gravado no curso; não influencia a cotação. */
  priceCents?: number;
  /** Flag do combo ligado: não nulo = combo ofertado (o valor gravado é só espelho da tabela). */
  comboExtraAnnualCents?: number | null;
  /** Quando informado nos dois lados, o monitor tem de ser do mesmo professor. */
  teacherId?: string;
  monitor?: { teacherId?: string } | null;
};

export type OfferEligibility =
  | { eligible: true; quote: PurchaseQuote }
  | { eligible: false; reason: 'COMBO_UNAVAILABLE' };

export function isComboEnabled(course: Pick<OfferCourse, 'comboExtraAnnualCents'>): boolean {
  const flag = course.comboExtraAnnualCents;
  return flag !== null && flag !== undefined;
}

/** O combo existe para este curso? (monitor do mesmo professor e combo ligado). */
export function isComboOfferable(course: OfferCourse): boolean {
  const monitor = course.monitor;
  if (!monitor) return false;
  if (course.teacherId !== undefined && monitor.teacherId !== undefined && monitor.teacherId !== course.teacherId) return false;
  return isComboEnabled(course);
}

export function evaluateCourseOffer(course: OfferCourse, kind: PurchaseKind, interval: PurchaseInterval): OfferEligibility {
  if (kind === 'COMBO' && !isComboOfferable(course)) return { eligible: false, reason: 'COMBO_UNAVAILABLE' };
  return { eligible: true, quote: quoteCoursePurchase({ kind, interval }) };
}
