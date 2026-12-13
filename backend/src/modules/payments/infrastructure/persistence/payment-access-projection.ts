import type { Prisma } from '@prisma/client';

/** Chave única da projeção studentId+monitorId: serializa sandbox/produção antes de ler o dono (o lock por pedido difere por ambiente). */
/**
 * Ordem de locks nas duas rotas (CHECKOUT_PAID anual e PAYMENT_CONFIRMED/RECEIVED): pedido → cobrança → projeção.
 * Nunca adquirir a projeção antes do pedido/cobrança, para não inverter a ordem entre transações concorrentes.
 */
export async function lockAccessProjection(transaction: { $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> }, studentId: string, monitorId: string) {
  const key = `student-access:${studentId}:${monitorId}`;
  await transaction.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL`;
}

export function paidAccessItemWhere(studentId: string, monitorId: string, environment: string, at: Date): Prisma.PaymentSubscriptionItemWhereInput {
  return {
    studentId,
    monitorId,
    subscription: {
      environment,
      accessRevocationReason: null,
      currentPeriodEnd: { gt: at },
      OR: [{ currentPeriodStart: null }, { currentPeriodStart: { lte: at } }],
    },
    OR: [
      { status: { in: ['ACTIVE', 'CANCEL_PENDING'] }, subscription: { status: { in: ['ACTIVE', 'CANCEL_PENDING'] } } },
      // Provider deletion stops recurrence while the portion already paid remains valid.
      { status: 'CANCELLED', subscription: { status: 'CANCELLED', cancelAtPeriodEnd: true } },
    ],
  };
}

export function legacyPaidAccessItemWhere(studentId: string, monitorId: string, at: Date): Prisma.BillingSubscriptionItemWhereInput {
  return {
    monitorId,
    status: { in: ['ACTIVE', 'PENDING_REMOVAL'] },
    OR: [{ currentPeriodEnd: null }, { currentPeriodEnd: { gt: at } }],
    subscription: {
      studentId,
      status: { in: ['ACTIVE', 'TRIALING'] },
      currentPeriodStart: { lte: at },
      currentPeriodEnd: { gt: at },
    },
  };
}

type PaidAccessProjection = {
  paymentSubscriptionItemId: string | null;
  subscriptionItemId: string | null;
  startsAt: Date | null;
  endsAt: Date;
  gatewaySubscriptionId: string | null;
  cancelledAt: Date | null;
  cancelAtPeriodEnd: boolean;
};

export async function findRemainingPaidAccess(
  transaction: Prisma.TransactionClient, studentId: string, monitorId: string,
  subscriptionId: string, environment: string, at: Date,
) {
  const [payment, legacy] = await Promise.all([
    transaction.paymentSubscriptionItem.findFirst({
      where: { ...paidAccessItemWhere(studentId, monitorId, environment, at), subscriptionId: { not: subscriptionId } },
      orderBy: [{ subscription: { currentPeriodEnd: 'desc' } }, { id: 'asc' }],
      select: { id: true, status: true, subscription: { select: {
        status: true, currentPeriodStart: true, currentPeriodEnd: true, cancelledAt: true, cancelAtPeriodEnd: true, providerSubscriptionId: true,
      } } },
    }),
    environment === 'PRODUCTION' ? transaction.billingSubscriptionItem.findMany({
      where: legacyPaidAccessItemWhere(studentId, monitorId, at),
      orderBy: { id: 'asc' },
      select: { id: true, status: true, currentPeriodEnd: true, subscription: { select: {
        currentPeriodStart: true, currentPeriodEnd: true, cancelledAt: true, cancelAtPeriodEnd: true, providerSubscriptionId: true,
      } } },
    }) : [],
  ]);

  const direct = payment?.subscription;
  let replacement: PaidAccessProjection | null = payment && direct?.currentPeriodEnd ? {
    paymentSubscriptionItemId: payment.id,
    subscriptionItemId: null,
    startsAt: direct.currentPeriodStart,
    endsAt: direct.currentPeriodEnd,
    gatewaySubscriptionId: direct.providerSubscriptionId,
    cancelledAt: direct.cancelledAt,
    cancelAtPeriodEnd: direct.cancelAtPeriodEnd || direct.status !== 'ACTIVE' || payment.status === 'CANCEL_PENDING',
  } : null;
  for (const item of legacy) {
    const billing = item.subscription;
    const endsAt = item.currentPeriodEnd && item.currentPeriodEnd < billing.currentPeriodEnd
      ? item.currentPeriodEnd : billing.currentPeriodEnd;
    if (replacement && replacement.endsAt >= endsAt) continue;
    replacement = {
      paymentSubscriptionItemId: null,
      subscriptionItemId: item.id,
      startsAt: billing.currentPeriodStart,
      endsAt,
      gatewaySubscriptionId: billing.providerSubscriptionId,
      cancelledAt: billing.cancelledAt,
      cancelAtPeriodEnd: billing.cancelAtPeriodEnd || item.status === 'PENDING_REMOVAL',
    };
  }
  return replacement;
}

/**
 * Acesso ao monitor que NÃO veio de compra (vaga patrocinada ativa). Estorno/chargeback de uma compra revoga só o que ela concedeu:
 * se a vaga continua valendo, a projeção volta ao fim da vaga em vez de ser cancelada. (A vaga em si nunca é alterada aqui.)
 */
export async function findRemainingSponsoredAccess(
  transaction: Prisma.TransactionClient, studentId: string, monitorId: string, environment: string, at: Date,
) {
  const seat = await transaction.sponsoredSeat.findFirst({
    where: { studentId, status: 'ACTIVE', accessRevokedAt: null, endsAt: { gt: at }, batch: { monitorId, environment } },
    orderBy: { endsAt: 'desc' },
    select: { startsAt: true, endsAt: true },
  });
  return seat?.endsAt ? { startsAt: seat.startsAt, endsAt: seat.endsAt } : null;
}
