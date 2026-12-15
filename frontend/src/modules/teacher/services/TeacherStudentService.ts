import { TeacherSessionError } from './TeacherSessionError';

const getBackendUrl = () => process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8443';

export interface TeacherStudentSubscription {
  id?: string;
  subscriptionId?: string;
  studentId: string;
  studentName?: string;
  fullName: string;
  email: string;
  avatarUrl?: string | null;
  monitorId: string;
  monitorName: string;
  status: string;
  priceCents: number;
  grossCents?: number;
  teacherPercentageSnapshot?: number;
  expectedTeacherCents?: number;
  settledTeacherCents?: number;
  splitStatus?: string;
  subscriptionStatus?: string;
  itemStatus?: string;
  startsAt: string;
  currentPeriodEnd?: string | null;
  nextDueDate?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  cancelledAt?: string | null;
  /** MONITOR (assinatura de monitor), COMBO (curso + monitor) ou COURSE. */
  kind?: 'MONITOR' | 'COMBO' | 'COURSE';
  courseTitle?: string | null;
  /** Período cobrado: MONTHLY ou ANNUAL (serviceMonths = 1 ou 12). */
  billingInterval?: 'MONTHLY' | 'ANNUAL';
  serviceMonths?: number;
  /** Equivalentes mensais calculados pela API: só a parte do professor (split) e o bruto, anual ÷ 12. */
  monthlyTeacherCents?: number;
  monthlyGrossCents?: number;
}

export const TeacherStudentService = {
  async listMine(): Promise<TeacherStudentSubscription[]> {
    const response = await fetch(`${getBackendUrl()}/api/v1/teachers/me/students/subscriptions`, {
      method: 'GET',
      credentials: 'include',
    });

    if (response.status === 401 || response.status === 403) throw new TeacherSessionError();
    if (!response.ok) throw new Error('Não foi possível carregar os alunos e assinaturas.');
    const payload = await response.json() as { data?: { items?: Array<Record<string, unknown>> } };
    const rows = Array.isArray(payload.data?.items) ? payload.data.items : [];
    return rows.map((row, index) => ({
      id: typeof row.id === 'string' ? row.id : `${row.studentId}-${row.monitorId}-${index}`,
      subscriptionId: typeof row.subscriptionId === 'string' ? row.subscriptionId : undefined,
      studentId: String(row.studentId),
      fullName: String(row.studentName ?? ''),
      email: String(row.email ?? ''),
      monitorId: String(row.monitorId),
      monitorName: String(row.monitorName ?? ''),
      status: String(row.itemStatus ?? row.subscriptionStatus ?? 'UNKNOWN'),
      priceCents: Number(row.grossCents ?? 0),
      grossCents: Number(row.grossCents ?? 0),
      teacherPercentageSnapshot: Number(row.teacherPercentageSnapshot ?? 0),
      expectedTeacherCents: Number(row.expectedTeacherCents ?? 0),
      settledTeacherCents: Number(row.settledTeacherCents ?? 0),
      splitStatus: String(row.splitStatus ?? 'PENDING'),
      subscriptionStatus: String(row.subscriptionStatus ?? 'UNKNOWN'),
      itemStatus: String(row.itemStatus ?? 'UNKNOWN'),
      startsAt: typeof row.createdAt === 'string' ? row.createdAt : '',
      currentPeriodEnd: typeof row.servicePeriodEnd === 'string' ? row.servicePeriodEnd : null,
      nextDueDate: null,
      createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
      cancelledAt: typeof row.cancelledAt === 'string' ? row.cancelledAt : null,
      kind: row.kind === 'COMBO' || row.kind === 'COURSE' ? row.kind : 'MONITOR',
      courseTitle: typeof row.courseTitle === 'string' ? row.courseTitle : null,
      billingInterval: row.billingInterval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY',
      serviceMonths: Number.isFinite(Number(row.serviceMonths)) && Number(row.serviceMonths) >= 1 ? Math.floor(Number(row.serviceMonths)) : row.billingInterval === 'ANNUAL' ? 12 : 1,
      monthlyTeacherCents: typeof row.monthlyTeacherCents === 'number' ? row.monthlyTeacherCents : undefined,
      monthlyGrossCents: typeof row.monthlyGrossCents === 'number' ? row.monthlyGrossCents : undefined,
    }));
  },
};
