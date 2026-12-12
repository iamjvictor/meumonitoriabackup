import type { Prisma } from '@prisma/client';

// Older versions stored estimates with neither identifier. Keep those records
// for audit while excluding them from displays and calculations of real splits.
export const observedPaymentSplitWhere = {
  OR: [{ providerSplitId: { not: null } }, { walletId: { not: null } }],
} satisfies Prisma.PaymentSplitWhereInput;
