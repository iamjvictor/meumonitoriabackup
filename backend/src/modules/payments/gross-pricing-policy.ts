import { z } from 'zod';
import { MAX_CATALOG_PRICE_CENTS, type PricingPolicy } from './domain/gross-pricing.js';
import { calculateAnnualPriceCents } from './domain/annual-plan-price.js';

const COURSE_BASE_FLOOR_MONTHLY_CENTS = 7990;
const COMBO_BASE_FLOOR_MONTHLY_CENTS = 9990;
const cents = z.coerce.number().int().positive().max(MAX_CATALOG_PRICE_CENTS).optional();
export const pricingPolicyEnvFields = {
  PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS: z.coerce.number().int().min(COURSE_BASE_FLOOR_MONTHLY_CENTS).max(MAX_CATALOG_PRICE_CENTS).optional(),
  PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS: z.coerce.number().int().min(COMBO_BASE_FLOOR_MONTHLY_CENTS).max(MAX_CATALOG_PRICE_CENTS).optional(),
  PRICING_COURSE_SUGGESTION_ANNUAL_CENTS: cents,
  PRICING_COMBO_SUGGESTION_ANNUAL_CENTS: cents,
};

type Config = { [Key in keyof typeof pricingPolicyEnvFields]?: number };
export function loadGrossPricingPolicy(config: Config): PricingPolicy {
  const courseFloor = config.PRICING_COURSE_PLATFORM_FLOOR_MONTHLY_CENTS ?? COURSE_BASE_FLOOR_MONTHLY_CENTS;
  const comboFloor = config.PRICING_COMBO_PLATFORM_FLOOR_MONTHLY_CENTS ?? COMBO_BASE_FLOOR_MONTHLY_CENTS;
  const courseSuggestion = config.PRICING_COURSE_SUGGESTION_ANNUAL_CENTS;
  const comboSuggestion = config.PRICING_COMBO_SUGGESTION_ANNUAL_CENTS;
  return {
    courseFloor: { monthly: courseFloor, annual: calculateAnnualPriceCents(courseFloor) },
    comboFloor: { monthly: comboFloor, annual: calculateAnnualPriceCents(comboFloor) },
    courseSuggestion: courseSuggestion === undefined ? undefined : { annual: courseSuggestion, monthly: Math.ceil(courseSuggestion * 5 / 48) },
    comboSuggestion: comboSuggestion === undefined ? undefined : { annual: comboSuggestion, monthly: Math.ceil(comboSuggestion * 5 / 48) },
  };
}
