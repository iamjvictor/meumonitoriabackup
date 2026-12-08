import type { Prisma } from '@prisma/client';

export const PURCHASE_EMAIL_SUPPRESSION_REASON = 'refunded_before_send';
const SUPPRESSED_CHARGE_STATES = new Set(['REFUNDED', 'PARTIALLY_REFUNDED', 'CHARGEBACK', 'CHARGEBACK_REVERSAL_PENDING']);

export function paymentIdForPaidEmail(key: string): string | undefined {
  if (key.startsWith('payment-success:')) return key.slice('payment-success:'.length) || undefined;
  if (key.startsWith('TEACHER_NEW_SALE:') && key.endsWith(':PAID')) {
    return key.slice('TEACHER_NEW_SALE:'.length, -':PAID'.length) || undefined;
  }
}

/**
 * A confirmação posterior pode sobrescrever PARTIALLY_REFUNDED na cobrança. O evento
 * aplicado, comprovado pela auditoria, preserva o fato de que já houve estorno parcial.
 */
export async function shouldSuppressPaidEmail(
  database: Pick<Prisma.TransactionClient, 'paymentCharge' | '$queryRaw'>,
  environment: string,
  paymentId: string,
  persistedCharge?: { status: string; subscriptionId: string },
) {
  const charge = persistedCharge ?? await database.paymentCharge.findUnique({
    where: { environment_providerPaymentId: { environment, providerPaymentId: paymentId } },
    select: { status: true, subscriptionId: true },
  });
  if (!charge) return false;
  if (SUPPRESSED_CHARGE_STATES.has(charge.status)) return true;
  const [result] = await database.$queryRaw<Array<{ refunded: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM payment_subscriptions s
      JOIN payment_audit_entries a ON a.student_id = s.student_id
      JOIN payment_webhook_events w ON w.id = CASE
        WHEN (a.after->>'eventId') ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
        THEN (a.after->>'eventId')::uuid END
      WHERE s.id = ${charge.subscriptionId}::uuid
        AND a.origin = 'ASAAS_WEBHOOK' AND a.reason = 'PAYMENT_PARTIALLY_REFUNDED'
        AND w.environment = ${environment} AND w.state = 'SUBSCRIPTION_STATE_APPLIED'
        AND trim(w.payload #>> '{payment,id}') = ${paymentId}
    ) AS refunded
  `;
  return result?.refunded ?? false;
}
