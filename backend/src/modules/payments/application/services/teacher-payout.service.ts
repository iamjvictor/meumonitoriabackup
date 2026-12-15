type TeacherSubscriptionRow = {
  id?: string; subscriptionId?: string;
  studentId: string; studentName: string; email: string; monitorId: string; monitorName: string;
  subscriptionStatus: string; itemStatus: string; grossCents: number; teacherPercentageSnapshot: string | number;
  expectedCents: number | null; settledCents: number | null; splitStatus: string; servicePeriodEnd: string | null;
  createdAt?: string | null; updatedAt?: string | null; cancelledAt?: string | null;
  /** Tipo da compra: assinatura de monitor (padrão), combo (curso + monitor) ou curso. */
  kind?: 'MONITOR' | 'COMBO' | 'COURSE'; courseId?: string | null; courseTitle?: string | null;
  /** Período do que foi cobrado: MONTHLY = 1 mês; ANNUAL = serviceMonths (12). */
  billingInterval?: 'MONTHLY' | 'ANNUAL'; serviceMonths?: number | null;
};

/** Meses cobertos por uma cobrança: mensal = 1; anual = serviceMonths (12 se faltar); qualquer valor inválido cai para 1 (mensal), nunca divide por zero. */
export function coveredMonths(billingInterval: 'MONTHLY' | 'ANNUAL' | undefined, serviceMonths: number | null | undefined): number {
  const months = Math.floor(Number(serviceMonths));
  if (Number.isFinite(months) && months >= 1) return months;
  return billingInterval === 'ANNUAL' ? 12 : 1;
}

/** Valor mensal equivalente em centavos inteiros (anual → ÷ 12, arredondado ao centavo mais próximo). */
export const monthlyEquivalentCents = (totalCents: number, months: number) => Math.round(totalCents / months);

type Repository = { listForTeacher(teacherId: string): Promise<TeacherSubscriptionRow[]> };

export class TeacherPayoutService {
  constructor(private readonly repository: Repository) {}

  async list(teacherId: string) {
    const rows = await this.repository.listForTeacher(teacherId);
    const items = rows.map((row) => {
      const percentage = Number(row.teacherPercentageSnapshot);
      const expectedTeacherCents = row.expectedCents ?? Math.round(row.grossCents * percentage / 100);
      const settledTeacherCents = row.settledCents ?? 0;
      const billingInterval = row.billingInterval ?? 'MONTHLY';
      const serviceMonths = coveredMonths(row.billingInterval, row.serviceMonths);
      return {
        id: row.id ?? null,
        subscriptionId: row.subscriptionId ?? null,
        studentId: row.studentId,
        studentName: row.studentName,
        email: row.email,
        monitorId: row.monitorId,
        monitorName: row.monitorName,
        subscriptionStatus: row.subscriptionStatus,
        itemStatus: row.itemStatus,
        kind: row.kind ?? 'MONITOR',
        courseId: row.courseId ?? null,
        courseTitle: row.courseTitle ?? null,
        billingInterval,
        serviceMonths,
        grossCents: row.grossCents,
        teacherPercentageSnapshot: percentage,
        expectedTeacherCents,
        // equivalentes mensais: só a parte do professor (split) e o bruto, ambos ÷ meses cobertos (anual ÷ 12)
        monthlyTeacherCents: monthlyEquivalentCents(expectedTeacherCents, serviceMonths),
        monthlyGrossCents: monthlyEquivalentCents(row.grossCents, serviceMonths),
        settledTeacherCents,
        splitStatus: row.splitStatus,
        servicePeriodEnd: row.servicePeriodEnd,
        createdAt: row.createdAt ?? null,
        updatedAt: row.updatedAt ?? null,
        cancelledAt: row.cancelledAt ?? null,
      };
    });
    const activeItems = items.filter((item) => item.itemStatus === 'ACTIVE' || item.itemStatus === 'CANCEL_PENDING');
    const summary = activeItems.reduce((acc, item) => ({
      grossCents: acc.grossCents + item.grossCents,
      expectedTeacherCents: acc.expectedTeacherCents + item.expectedTeacherCents,
      settledTeacherCents: acc.settledTeacherCents + item.settledTeacherCents,
      pendingTeacherCents: acc.pendingTeacherCents + Math.max(item.expectedTeacherCents - item.settledTeacherCents, 0),
      monthlyTeacherCents: acc.monthlyTeacherCents + item.monthlyTeacherCents,
      monthlyGrossCents: acc.monthlyGrossCents + item.monthlyGrossCents,
    }), { grossCents: 0, expectedTeacherCents: 0, settledTeacherCents: 0, pendingTeacherCents: 0, monthlyTeacherCents: 0, monthlyGrossCents: 0 });
    return { items, summary };
  }
}
