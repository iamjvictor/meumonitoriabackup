import { resolveCourseCoverUrl } from './storage/course-cover-url.js';
import { createCourseVideoGcsStorage, type CourseVideoStorage } from './storage/course-video-gcs.storage.js';
import { standardPrice } from '../payments/domain/standard-pricing.js';
import { evaluateCourseOffer, isComboEnabled, type OfferCourse } from './purchases/course-offer-eligibility.js';

// Vitrine pública de cursos. Regras: allowlist por env, sem divisão professor/plataforma na resposta,
// Preços mensal e anual vêm da tabela padrão (a mesma do checkout); o preço gravado no curso é só espelho.

export type PublicCourseRow = {
  id: string;
  title: string;
  description: string | null;
  coverKey: string | null;
  /** Espelho gravado; a vitrine usa a tabela padrão. */
  priceCents?: number;
  monitorId: string | null;
  monitor: { name: string; teacherId?: string } | null;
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
  /** Parcela anual (12x). */
  annualInstallmentCents: number;
  monthlyReferenceCents: number;
  lessonCount: number;
  /** Preço cobrado no mensal (mesmo valor do checkout). */
  monthlyPriceCents: number;
  combo: { annualPriceCents: number; annualInstallmentCents: number; monthlyReferenceCents: number; monthlyPriceCents: number; purchasable: boolean; purchasableByPeriod: { MONTHLY: boolean; ANNUAL: boolean } } | null;
  purchasable: boolean;
  /** Elegibilidade por período, pela mesma avaliação do checkout. */
  purchasableByPeriod: { MONTHLY: boolean; ANNUAL: boolean };
};

export function parsePublicCoursesAllowlist(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean));
}

export function isTeacherListedForPublicCourses(username: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!username) return false;
  const allowlist = parsePublicCoursesAllowlist(env.PUBLIC_COURSES_ENABLED_TEACHERS);
  // "*" libera a vitrine para todos os professores.
  return allowlist.has('*') || allowlist.has(username.trim().toLowerCase());
}

// Ponto único de elegibilidade do combo: course-offer-eligibility (compartilhado com o checkout).
export const comboOfferEnabled = isComboEnabled;

export function publicCourseCoverUrl(coverKey: string | null, env: NodeJS.ProcessEnv = process.env, now: Date = new Date(), storage?: CourseVideoStorage): Promise<string | null> {
  if (!coverKey) return Promise.resolve(null);
  return resolveCourseCoverUrl(storage ?? createCourseVideoGcsStorage(env), coverKey, now);
}

type PeriodFlags = { MONTHLY: boolean; ANNUAL: boolean };

function offerFor(row: PublicCourseRow, kind: 'COURSE' | 'COMBO') {
  const course: OfferCourse = { priceCents: row.priceCents, comboExtraAnnualCents: row.comboExtraAnnualCents ?? null, monitor: row.monitor };
  const monthly = evaluateCourseOffer(course, kind, 'MONTHLY'), annual = evaluateCourseOffer(course, kind, 'ANNUAL');
  return {
    byPeriod: { MONTHLY: monthly.eligible, ANNUAL: annual.eligible } as PeriodFlags,
  };
}

/** Preços da tabela padrão; cada oferta (curso/combo × mensal/anual) usa a MESMA avaliação do checkout. Combo desligado não aparece; combo ligado sem monitor elegível aparece com purchasable=false. */
export function buildPublicCourseItem(row: PublicCourseRow, coverUrl: string | null): PublicCourseItem {
  const courseMonthly = standardPrice('COURSE', 'MONTHLY');
  const courseAnnual = standardPrice('COURSE', 'ANNUAL');
  const comboMonthly = standardPrice('COMBO', 'MONTHLY');
  const comboAnnual = standardPrice('COMBO', 'ANNUAL');
  const course = offerFor(row, 'COURSE');
  const combo = isComboEnabled(row) ? offerFor(row, 'COMBO') : null;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    coverUrl,
    monitorId: row.monitorId,
    monitorName: row.monitor?.name ?? null,
    annualPriceCents: courseAnnual.grossCents,
    annualInstallmentCents: courseAnnual.installmentCents!,
    monthlyReferenceCents: courseMonthly.grossCents,
    monthlyPriceCents: courseMonthly.grossCents,
    lessonCount: row.modules.reduce((sum, module) => sum + module._count.lessons, 0),
    combo: combo
      ? { annualPriceCents: comboAnnual.grossCents, annualInstallmentCents: comboAnnual.installmentCents!, monthlyReferenceCents: comboMonthly.grossCents, monthlyPriceCents: comboMonthly.grossCents, purchasable: combo.byPeriod.MONTHLY && combo.byPeriod.ANNUAL, purchasableByPeriod: combo.byPeriod }
      : null,
    purchasable: course.byPeriod.MONTHLY && course.byPeriod.ANNUAL,
    purchasableByPeriod: course.byPeriod,
  };
}
