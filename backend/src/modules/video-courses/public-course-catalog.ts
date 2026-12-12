import { createPresignedVideoReadUrl } from './storage/s3-upload.service.js';

// Vitrine pública de cursos. Regras: allowlist por env, sem divisão professor/plataforma na resposta,
// purchasable sempre false (sem checkout nesta etapa).

export type PublicCourseRow = {
  id: string;
  title: string;
  description: string | null;
  coverKey: string | null;
  priceCents: number;
  monitorId: string | null;
  monitor: { name: string } | null;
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
  combo: { annualPriceCents: number; monthlyReferenceCents: number } | null;
  purchasable: false;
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

export function buildPublicCourseItem(row: PublicCourseRow, coverUrl: string | null): PublicCourseItem {
  const annual = row.priceCents;
  const extra = resolveComboExtraAnnualCents(row);
  const comboAnnual = extra === null ? null : annual + extra;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    coverUrl,
    monitorId: row.monitorId,
    monitorName: row.monitor?.name ?? null,
    annualPriceCents: annual,
    monthlyReferenceCents: monthlyReferenceCents(annual),
    lessonCount: row.modules.reduce((sum, module) => sum + module._count.lessons, 0),
    combo: comboAnnual === null ? null : { annualPriceCents: comboAnnual, monthlyReferenceCents: monthlyReferenceCents(comboAnnual) },
    purchasable: false,
  };
}
