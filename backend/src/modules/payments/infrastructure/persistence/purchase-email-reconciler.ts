import { prisma } from '../../../../lib/prisma.js';
import type { PaymentEventRepository } from './payment-event.repository.js';

const MAX_BATCH_SIZE = 50;
const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

export type PurchaseEmailReconciliationCandidate = {
  subscriptionId: string;
  chargeId: string | null;
  eventId: string;
};

type Settings = { enabled: boolean; since?: Date; environment: 'SANDBOX' | 'PRODUCTION' };
type Run = { signal: AbortSignal; deadlineAt: number; now?: Date; limit?: number };

export function createPurchaseEmailReconciler(settings: Settings, payments: Pick<PaymentEventRepository, 'recoverPurchaseEmails'>) {
  return async ({ signal, deadlineAt, now = new Date(), limit = MAX_BATCH_SIZE }: Run) => {
    const configuredCutoff = settings.since?.getTime();
    if (!settings.enabled || configuredCutoff === undefined || !Number.isFinite(configuredCutoff)) return 0;
    const cutoff = new Date(Math.max(configuredCutoff, now.getTime() - MAX_LOOKBACK_MS));
    if (cutoff >= now || limit < 1 || Date.now() >= deadlineAt) return 0;
    signal.throwIfAborted();

    // O estado local determina a elegibilidade. O evento correspondente fornece forma de pagamento, link e estornos.
    // ACCEPTED, BLOCKED e demais estados continuam ocupando a chave, mesmo com o payload cifrado já apagado.
    const candidates = await prisma.$queryRaw<PurchaseEmailReconciliationCandidate[]>`
      WITH eligible AS (
        SELECT c.subscription_id, c.id AS charge_id, c.last_provider_event_id AS event_id,
               c.last_provider_event_at AS occurred_at, c.provider_payment_id AS resource_id, c.status
        FROM payment_charges c
        WHERE c.environment = ${settings.environment}
          AND c.last_provider_event_at > ${cutoff} AND c.last_provider_event_at <= ${now}
          AND (
            (c.status IN ('CONFIRMED', 'RECEIVED') AND c.service_period_end IS NOT NULL)
            OR c.status IN ('OVERDUE', 'REFUNDED')
            OR (c.status = 'PARTIALLY_REFUNDED' AND NOT EXISTS (
              SELECT 1 FROM payment_subscriptions s WHERE s.id = c.subscription_id AND s.access_revocation_reason = 'REFUND'
            ))
          )
        UNION ALL
        SELECT s.id, NULL::uuid, s.last_provider_event_id, s.last_provider_event_at,
               COALESCE(s.provider_subscription_id, s.id::text), s.status
        FROM payment_subscriptions s
        WHERE s.environment = ${settings.environment}
          AND s.last_provider_event_at > ${cutoff} AND s.last_provider_event_at <= ${now}
          AND s.status IN ('CANCELLED', 'CANCEL_PENDING')
      ), keyed AS (
        SELECT e.*, CASE w.event_type
          WHEN 'PAYMENT_CONFIRMED' THEN 'payment-success:' || e.resource_id
          WHEN 'PAYMENT_RECEIVED' THEN 'payment-success:' || e.resource_id
          WHEN 'PAYMENT_OVERDUE' THEN 'PAYMENT_OVERDUE:' || e.resource_id || ':OVERDUE'
          WHEN 'PAYMENT_REFUNDED' THEN 'PAYMENT_REFUNDED:' || e.resource_id || ':REFUNDED'
          WHEN 'PAYMENT_PARTIALLY_REFUNDED' THEN 'PAYMENT_REFUNDED:' || e.resource_id || ':PARTIALLY_REFUNDED'
          ELSE 'SUBSCRIPTION_CANCELED:' || e.resource_id || ':CANCELED'
        END AS student_key,
        CASE WHEN e.status IN ('CONFIRMED', 'RECEIVED') AND EXISTS (
          SELECT 1 FROM payment_subscription_items i JOIN teachers t ON t.id = i.teacher_id
          WHERE i.subscription_id = e.subscription_id
        ) THEN 'TEACHER_NEW_SALE:' || e.resource_id || ':PAID' END AS teacher_key
        FROM eligible e JOIN payment_webhook_events w ON w.id = CASE
          WHEN e.event_id ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' THEN e.event_id::uuid END
          AND w.environment = ${settings.environment}
        WHERE (
          e.status IN ('CONFIRMED', 'RECEIVED') AND w.event_type IN ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED')
            AND w.state = 'PAYMENT_ACCESS_APPLIED'
        ) OR (
          w.state = 'SUBSCRIPTION_STATE_APPLIED' AND (
            (e.status = 'OVERDUE' AND w.event_type = 'PAYMENT_OVERDUE')
            OR (e.status = 'CANCELLED' AND w.event_type = 'SUBSCRIPTION_DELETED')
            OR (e.status = 'CANCEL_PENDING' AND w.event_type = 'SUBSCRIPTION_INACTIVATED')
            OR (
              ((e.status = 'REFUNDED' AND w.event_type = 'PAYMENT_REFUNDED')
                OR (e.status = 'PARTIALLY_REFUNDED' AND w.event_type = 'PAYMENT_PARTIALLY_REFUNDED'))
              AND (
                (e.status = 'REFUNDED' AND trim(w.payload #>> '{payment,value}') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$')
                OR EXISTS (
                  SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.payload #> '{payment,refunds}') = 'array'
                    THEN w.payload #> '{payment,refunds}' ELSE '[]'::jsonb END) refund
                  WHERE COALESCE(NULLIF(upper(trim(refund->>'status')), ''), 'DONE') = 'DONE'
                    AND trim(refund->>'value') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
                )
              )
            )
          )
        )
      )
      SELECT k.subscription_id AS "subscriptionId", k.charge_id AS "chargeId", k.event_id AS "eventId"
      FROM keyed k
      WHERE NOT EXISTS (
        SELECT 1 FROM email_outbox_messages m WHERE m.environment = ${settings.environment} AND m.idempotency_key = k.student_key
      ) OR (
        k.teacher_key IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM email_outbox_messages m WHERE m.environment = ${settings.environment} AND m.idempotency_key = k.teacher_key
        )
      )
      ORDER BY k.occurred_at, k.event_id, k.charge_id
      LIMIT ${Math.min(MAX_BATCH_SIZE, Math.floor(limit))}
    `;
    let recovered = 0;
    for (const candidate of candidates) {
      signal.throwIfAborted();
      if (Date.now() >= deadlineAt) break;
      if (await payments.recoverPurchaseEmails(settings.environment, candidate)) recovered++;
    }
    return recovered;
  };
}
