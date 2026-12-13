import { createPresignedVideoReadUrl } from './storage/s3-upload.service.js';
import type { PricingPolicy } from '../payments/domain/gross-pricing.js';
import { quoteCoursePurchase } from './purchases/course-purchase.pricing.js';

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
  combo: { annualPriceCents: number; monthlyReferenceCents: number; monthlyPriceCents: number } | null;
  purchasable: boolean;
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

// Ponto único de cálculo do combo: mesma regra do domínio de preços (acréscimo >= 0; 0 = combo pelo preço do curso; null = sem combo).
export function resolveComboExtraAnnualCents(row: Pick<PublicCourseRow, 'comboExtraAnnualCents'>): number | null {
  const extra = row.comboExtraAnnualCents;
  return Number.isInteger(extra) && (extra as number) >= 0 ? (extra as number) : null;
}

export function publicCourseCoverUrl(coverKey: string | null, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): string | null {
  if (!coverKey) return null;
  try {
    return createPresignedVideoReadUrl({ env, objectKey: coverKey, now });
  } catch {
    return null;
  }
}

type Quoted = { annual: number; monthly: number };

function tryQuote(input: { kind: 'COURSE' | 'COMBO'; coursePriceCents: number; comboExtraAnnualCents?: number | null; monitor?: { priceCents: number; teacherPercentage: string } | null }, policy: PricingPolicy): Quoted | null {
  try {
    return {
      annual: quoteCoursePurchase({ ...input, interval: 'ANNUAL', policy }).grossCents,
      monthly: quoteCoursePurchase({ ...input, interval: 'MONTHLY', policy }).grossCents,
    };
  } catch {
    return null;
  }
}

/** Com `policy`, os preços saem do mesmo cálculo do checkout; sem ela (ou se a cotação falhar) o item não é comprável e usa a referência antiga. */
export function buildPublicCourseItem(row: PublicCourseRow, coverUrl: string | null, policy?: PricingPolicy): PublicCourseItem {
  const referenceAnnual = row.priceCents;
  const extra = resolveComboExtraAnnualCents(row);
  const course = policy ? tryQuote({ kind: 'COURSE', coursePriceCents: row.priceCents }, policy) : null;
  const monitor = row.monitor;
  const comboQuote = policy && extra !== null && monitor && monitor.priceCents !== undefined && monitor.teacherPercentage !== undefined
    ? tryQuote({ kind: 'COMBO', coursePriceCents: row.priceCents, comboExtraAnnualCents: extra, monitor: { priceCents: monitor.priceCents, teacherPercentage: monitor.teacherPercentage.toString() } }, policy)
    : null;
  const annual = course?.annual ?? referenceAnnual;
  const monthly = course?.monthly ?? monthlyReferenceCents(referenceAnnual);
  const comboAnnual = comboQuote?.annual ?? (extra === null ? null : referenceAnnual + extra);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    coverUrl,
    monitorId: row.monitorId,
    monitorName: row.monitor?.name ?? null,
    annualPriceCents: annual,
    monthlyReferenceCents: monthlyReferenceCents(annual),
    monthlyPriceCents: monthly,
    lessonCount: row.modules.reduce((sum, module) => sum + module._count.lessons, 0),
    combo: comboAnnual === null ? null : { annualPriceCents: comboAnnual, monthlyReferenceCents: monthlyReferenceCents(comboAnnual), monthlyPriceCents: comboQuote?.monthly ?? monthlyReferenceCents(comboAnnual) },
    purchasable: course !== null,
  };
}
