import { prisma } from '../../../../lib/prisma.js';
import type { PaymentEventRepository } from './payment-event.repository.js';

const MAX_BATCH_SIZE = 50;
const PROVIDER_EVENT_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

export type PurchaseEmailReconciliationCandidate = {
  subscriptionId: string;
  chargeId: string | null;
  eventId: string;
  resourceId: string;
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

    // Cada chave é reconstruída a partir de um evento aplicado, inclusive depois que o estado da cobrança muda.
    // A auditoria distingue os eventos de ciclo de vida realmente aplicados dos antigos ignorados como obsoletos.
    const candidates = await prisma.$queryRaw<PurchaseEmailReconciliationCandidate[]>`
      WITH events AS (
        SELECT w.id, w.event_type, w.state, w.payload,
               NULLIF(trim(w.payload #>> '{payment,id}'), '') AS payment_id,
               COALESCE(NULLIF(trim(w.payload #>> '{subscription,id}'), ''),
                 NULLIF(trim(w.payload->>'subscriptionId'), ''), NULLIF(trim(w.payload #>> '{payment,subscription}'), '')) AS subscription_id,
               COALESCE(NULLIF(trim(w.payload #>> '{subscription,externalReference}'), ''),
                 NULLIF(trim(w.payload #>> '{payment,externalReference}'), '')) AS external_reference,
               CASE WHEN (w.payload->>'dateCreated') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T]'
                      AND pg_input_is_valid(w.payload->>'dateCreated', 'timestamp with time zone')
                    THEN CASE WHEN (w.payload->>'dateCreated') ~ '([zZ]|[+-][0-9]{2}:[0-9]{2}|[+-][0-9]{4})$'
                         THEN (w.payload->>'dateCreated')::timestamptz
                         ELSE (w.payload->>'dateCreated')::timestamp AT TIME ZONE ${PROVIDER_EVENT_TIME_ZONE} END
                    ELSE w.created_at AT TIME ZONE 'UTC' END AS occurred_at
        FROM payment_webhook_events w
        WHERE w.environment = ${settings.environment}
          AND w.created_at > ${cutoff}::timestamptz - interval '1 day'
          AND (
            (w.state = 'PAYMENT_ACCESS_APPLIED' AND w.event_type IN ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED')
              -- Só a 1ª parcela tem e-mail; as demais não podem contar como e-mail faltando.
              AND (w.payload #>> '{payment,installment}' IS NULL OR COALESCE(w.payload #>> '{payment,installmentNumber}', '1') = '1'))
            OR (w.state = 'SUBSCRIPTION_STATE_APPLIED' AND w.event_type IN (
              'PAYMENT_OVERDUE', 'PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED', 'SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED'
            ))
          )
      ), eligible AS (
        SELECT s.id AS subscription_id, c.id AS charge_id, e.id AS event_id, e.occurred_at, e.event_type,
               CASE WHEN e.event_type = 'PAYMENT_REFUNDED' THEN NULLIF(trim(e.payload #>> '{payment,installment}'), '') END AS installment_id,
               COALESCE(c.provider_payment_id, applied.after->>'providerSubscriptionId', s.id::text) AS resource_id
        FROM events e
        LEFT JOIN payment_charges c ON c.environment = ${settings.environment} AND c.provider_payment_id = e.payment_id
          AND e.event_type NOT IN ('SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED')
        JOIN payment_subscriptions s ON s.environment = ${settings.environment} AND (
          s.id = c.subscription_id OR (e.event_type IN ('SUBSCRIPTION_DELETED', 'SUBSCRIPTION_INACTIVATED') AND (
            s.provider_subscription_id = e.subscription_id
            OR EXISTS (SELECT 1 FROM payment_orders o WHERE o.id = s.order_id
              AND o.environment = ${settings.environment} AND o.external_reference = e.external_reference
              AND (e.subscription_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM payment_subscriptions linked WHERE linked.environment = ${settings.environment}
                  AND linked.provider_subscription_id = e.subscription_id
              )))
          ))
        )
        LEFT JOIN LATERAL (
          SELECT a.after FROM payment_audit_entries a WHERE a.student_id = s.student_id AND a.origin = 'ASAAS_WEBHOOK'
            AND a.reason = e.event_type AND a.after->>'eventId' = e.id::text
          LIMIT 1
        ) applied ON e.state = 'SUBSCRIPTION_STATE_APPLIED'
        WHERE e.occurred_at > ${cutoff} AND e.occurred_at <= ${now}
          AND ((e.state = 'PAYMENT_ACCESS_APPLIED' AND c.service_period_end IS NOT NULL) OR applied.after IS NOT NULL)
          AND (
            e.event_type NOT IN ('PAYMENT_REFUNDED', 'PAYMENT_PARTIALLY_REFUNDED')
            OR (e.event_type = 'PAYMENT_REFUNDED' AND trim(e.payload #>> '{payment,value}') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$')
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.payload #> '{payment,refunds}') = 'array'
                THEN e.payload #> '{payment,refunds}' ELSE '[]'::jsonb END) refund
              WHERE COALESCE(NULLIF(upper(trim(refund->>'status')), ''), 'DONE') = 'DONE'
                AND trim(refund->>'value') ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?$'
            )
          )
      ), keyed AS (
        SELECT e.*, CASE e.event_type
          WHEN 'PAYMENT_CONFIRMED' THEN 'payment-success:' || e.resource_id
          WHEN 'PAYMENT_RECEIVED' THEN 'payment-success:' || e.resource_id
          WHEN 'PAYMENT_OVERDUE' THEN 'PAYMENT_OVERDUE:' || e.resource_id || ':OVERDUE'
          WHEN 'PAYMENT_REFUNDED' THEN 'PAYMENT_REFUNDED:' || COALESCE(e.installment_id, e.resource_id) || ':REFUNDED'
          WHEN 'PAYMENT_PARTIALLY_REFUNDED' THEN 'PAYMENT_REFUNDED:' || e.resource_id || ':PARTIALLY_REFUNDED'
          ELSE 'SUBSCRIPTION_CANCELED:' || e.resource_id || ':CANCELED'
        END AS student_key,
        CASE WHEN e.event_type IN ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED') AND EXISTS (
          SELECT 1 FROM payment_subscription_items i JOIN teachers t ON t.id = i.teacher_id
          WHERE i.subscription_id = e.subscription_id
        ) THEN 'TEACHER_NEW_SALE:' || e.resource_id || ':PAID' END AS teacher_key
        FROM eligible e
      ), missing AS (
        SELECT DISTINCT ON (k.student_key) k.*
        FROM keyed k
        WHERE NOT EXISTS (
          SELECT 1 FROM email_outbox_messages m WHERE m.environment = ${settings.environment} AND m.idempotency_key = k.student_key
        ) OR (
          k.teacher_key IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM email_outbox_messages m WHERE m.environment = ${settings.environment} AND m.idempotency_key = k.teacher_key
          )
        )
        ORDER BY k.student_key, k.occurred_at, k.event_id
      )
      SELECT subscription_id AS "subscriptionId", charge_id AS "chargeId", event_id AS "eventId", resource_id AS "resourceId"
      FROM missing
      ORDER BY occurred_at, event_id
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
