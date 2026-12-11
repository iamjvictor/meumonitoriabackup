import { Prisma } from '@prisma/client';
import type { AsaasEnvironment } from '../infrastructure/providers/asaas/asaas.config.js';

type PayoutAccount = { walletId: string | null; status: string; generalStatus: string | null };
type PayoutTeacher = { currentPaymentAccount: PayoutAccount | null; teacherPercentage: Prisma.Decimal };

export class CheckoutTeacherPayoutUnavailableError extends Error {
  constructor() {
    super('A conta de recebimento do professor ainda não permite repasse.');
    this.name = 'CheckoutTeacherPayoutUnavailableError';
  }
}

export function resolveCheckoutPayout(teacher: PayoutTeacher, environment: AsaasEnvironment) {
  const account = teacher.currentPaymentAccount;
  const status = account?.status.toUpperCase();
  const general = account?.generalStatus?.toUpperCase();
  // Na produção, uma situação geral conhecida precisa concordar com a aprovação local.
  const approved = environment === 'production'
    ? status === 'APPROVED' && (general == null || general === 'APPROVED')
    : status === 'APPROVED' || general === 'APPROVED';
  const rate = new Prisma.Decimal(teacher.teacherPercentage);
  const walletId = approved && rate.gt(0) ? account?.walletId?.trim() || null : null;

  if (environment === 'production' && (!walletId || rate.gt(100))) {
    throw new CheckoutTeacherPayoutUnavailableError();
  }
  return { walletId, percentage: walletId ? rate.toFixed(4) : '0.0000' };
}
