import { resolveCourseCoverUrl } from './storage/course-cover-url.js';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from './storage/course-video-gcs.storage.js';
import type { PricingPolicy } from '../payments/domain/gross-pricing.js';
import { evaluateCourseOffer, resolveComboExtraAnnualCents as resolveExtra, type OfferCourse } from './purchases/course-offer-eligibility.js';

// Vitrine pública de cursos. Regras: allowlist por env, sem divisão professor/plataforma na resposta,
// Preços mensal e anual vêm de quoteCoursePurchase (o mesmo cálculo do checkout); purchasable = cotação válida.

export type PublicCourseRow = {
  id: string;
  title: string;
  description: string | null;
  coverKey: string | null;
  priceCents: number;
  monitorId: string | null;
  /** priceCents/teacherPercentage só são necessários para cotar o combo. */
  monitor: { name: string; priceCents?: number; teacherPercentage?: { toString(): string } | number | string } | null;
  modules: Array<{ _count: { lessons: number } }>;
  // video_courses.combo_extra_annual_cents: null = sem combo próprio na vitrine.
  comboExtraAnnualCents?: number | null;
};

export type PublicCourseItem = {
  id: string;
  title: string;
  description: string | null;
  coverUrl: string | null;
  monitorId: string | null;
  monitorName: string | null;
  annualPriceCents: number;
  monthlyReferenceCents: number;
  lessonCount: number;
  /** Preço cobrado no mensal (mesmo valor do checkout). */
  monthlyPriceCents: number;
  combo: { annualPriceCents: number; monthlyReferenceCents: number; monthlyPriceCents: number; purchasable: boolean; purchasableByPeriod: { MONTHLY: boolean; ANNUAL: boolean } } | null;
  purchasable: boolean;
  /** Elegibilidade por período, pela mesma avaliação do checkout. */
  purchasableByPeriod: { MONTHLY: boolean; ANNUAL: boolean };
};

export function parsePublicCoursesAllowlist(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean));
}

export function isTeacherListedForPublicCourses(username: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!username) return false;
  return parsePublicCoursesAllowlist(env.PUBLIC_COURSES_ENABLED_TEACHERS).has(username.trim().toLowerCase());
}

// ceil(annual × 5 / 48) em inteiros.
export function monthlyReferenceCents(annualCents: number): number {
  return Math.floor((annualCents * 5 + 47) / 48);
}

// Ponto único de cálculo do combo: course-offer-eligibility (compartilhado com o checkout).
export const resolveComboExtraAnnualCents = resolveExtra;

export function publicCourseCoverUrl(coverKey: string | null, env: NodeJS.ProcessEnv = process.env, now: Date = new Date(), storage?: CourseVideoStorage): Promise<string | null> {
  if (!coverKey) return Promise.resolve(null);
  return resolveCourseCoverUrl(storage ?? createCourseVideoGcsStorage(env), coverKey, now);
}

type PeriodFlags = { MONTHLY: boolean; ANNUAL: boolean };

function offerFor(row: PublicCourseRow, kind: 'COURSE' | 'COMBO', policy: PricingPolicy | undefined) {
  const course: OfferCourse = { priceCents: row.priceCents, comboExtraAnnualCents: row.comboExtraAnnualCents ?? null, monitor: row.monitor };
  const eval_ = (interval: 'MONTHLY' | 'ANNUAL') => (policy ? evaluateCourseOffer(course, kind, interval, policy) : null);
  const monthly = eval_('MONTHLY'), annual = eval_('ANNUAL');
  return {
    monthlyCents: monthly?.eligible ? monthly.quote.grossCents : null,
    annualCents: annual?.eligible ? annual.quote.grossCents : null,
    byPeriod: { MONTHLY: Boolean(monthly?.eligible), ANNUAL: Boolean(annual?.eligible) } as PeriodFlags,
  };
}

/** Sem `policy` nada é comprável. Cada oferta (curso/combo × mensal/anual) usa a MESMA avaliação do checkout. Combo sem acréscimo não aparece; combo sem cotação/monitor elegível aparece com purchasable=false. */
export function buildPublicCourseItem(row: PublicCourseRow, coverUrl: string | null, policy?: PricingPolicy): PublicCourseItem {
  const course = offerFor(row, 'COURSE', policy);
  const extra = resolveComboExtraAnnualCents(row);
  // Sem acréscimo cadastrado não há combo (nem na vitrine nem no checkout); com acréscimo, aparece e carrega o próprio purchasable.
  const combo = extra !== null ? offerFor(row, 'COMBO', policy) : null;
  const annual = course.annualCents ?? row.priceCents;
  const comboAnnual = combo ? combo.annualCents ?? row.priceCents + extra! : null;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    coverUrl,
    monitorId: row.monitorId,
    monitorName: row.monitor?.name ?? null,
    annualPriceCents: annual,
    monthlyReferenceCents: monthlyReferenceCents(annual),
    monthlyPriceCents: course.monthlyCents ?? monthlyReferenceCents(row.priceCents),
    lessonCount: row.modules.reduce((sum, module) => sum + module._count.lessons, 0),
    combo: combo && comboAnnual !== null
      ? { annualPriceCents: comboAnnual, monthlyReferenceCents: monthlyReferenceCents(comboAnnual), monthlyPriceCents: combo.monthlyCents ?? monthlyReferenceCents(comboAnnual), purchasable: combo.byPeriod.MONTHLY && combo.byPeriod.ANNUAL, purchasableByPeriod: combo.byPeriod }
      : null,
    purchasable: course.byPeriod.MONTHLY && course.byPeriod.ANNUAL,
    purchasableByPeriod: course.byPeriod,
  };
}
