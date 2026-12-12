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
