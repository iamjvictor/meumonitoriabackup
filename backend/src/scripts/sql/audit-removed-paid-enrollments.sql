\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL statement_timeout = '30s';

-- Use one environment per run. Invalid values yield no candidates.
WITH params AS (
  SELECT :'payments_env'::text AS environment, CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS as_of
  WHERE :'payments_env' IN ('SANDBOX', 'PRODUCTION')
),
candidates AS (
  SELECT p.environment, p.as_of, e.id AS enrollment_id, e.student_id, e.monitor_id,
         e.updated_at AS enrollment_updated_at, e.payment_subscription_item_id AS removed_item_id,
         previous.id AS removed_subscription_id, previous.access_revocation_reason AS removed_revocation_reason,
         i.id AS paid_item_id, s.id AS paid_subscription_id, o.id AS paid_order_id,
         o.created_at AS order_created_at, s.current_period_start, s.current_period_end,
         confirmed.id AS supporting_charge_id, confirmed.paid_at,
         CASE WHEN confirmed.id IS NOT NULL THEN GREATEST(s.current_period_start, confirmed.service_period_start) END AS verified_paid_start,
         CASE WHEN confirmed.id IS NOT NULL THEN LEAST(s.current_period_end, confirmed.service_period_end) END AS verified_paid_end,
         COUNT(*) OVER (PARTITION BY e.id) AS candidate_count
  FROM params p
  JOIN student_enrollments e ON e.status = 'REMOVED'
  JOIN payment_subscription_items old_item ON old_item.id = e.payment_subscription_item_id
       AND old_item.student_id = e.student_id AND old_item.monitor_id = e.monitor_id
  JOIN payment_subscriptions previous ON previous.id = old_item.subscription_id
       AND previous.environment = p.environment AND previous.student_id = e.student_id
  JOIN payment_subscription_items i ON i.student_id = e.student_id AND i.monitor_id = e.monitor_id
       AND i.status = 'ACTIVE'
  JOIN payment_subscriptions s ON s.id = i.subscription_id AND s.student_id = e.student_id
       AND s.environment = p.environment AND s.status = 'ACTIVE' AND s.access_revocation_reason IS NULL
       AND s.current_period_start <= p.as_of AND s.current_period_end > p.as_of
  JOIN payment_orders o ON o.id = s.order_id AND o.student_id = e.student_id
       AND o.environment = p.environment AND o.status = 'PAYMENT_CONFIRMED' AND o.gross_cents > 0
  JOIN payment_order_items oi ON oi.order_id = o.id AND oi.monitor_id = i.monitor_id AND oi.teacher_id = i.teacher_id
       AND (i.order_item_id IS NULL OR i.order_item_id = oi.id)
  LEFT JOIN LATERAL (
    SELECT c.id, c.service_period_start, c.service_period_end, COALESCE(c.received_at, c.confirmed_at) AS paid_at
    FROM payment_charges c
    WHERE c.subscription_id = s.id AND c.environment = p.environment
      AND c.status IN ('CONFIRMED', 'RECEIVED') AND c.gross_cents > 0
      AND COALESCE(c.received_at, c.confirmed_at) <= p.as_of
      AND c.service_period_start <= p.as_of AND c.service_period_end > p.as_of
    ORDER BY COALESCE(c.received_at, c.confirmed_at) DESC, c.id
    LIMIT 1
  ) confirmed ON true
),
evidence AS (
  SELECT c.*,
         EXISTS (
           SELECT 1 FROM payment_charges charge
           WHERE charge.subscription_id = c.paid_subscription_id AND charge.environment = c.environment
             AND charge.status IN ('REFUNDED', 'PARTIALLY_REFUNDED', 'CHARGEBACK', 'CHARGEBACK_REVERSAL_PENDING')
             AND COALESCE(charge.last_provider_event_at, charge.updated_at) >= COALESCE(c.paid_at, c.current_period_start)
         ) AS adverse_same_subscription,
         EXISTS (
           SELECT 1
           FROM payment_subscription_items other_item
           JOIN payment_subscriptions other ON other.id = other_item.subscription_id
             AND other.environment = c.environment AND other.student_id = c.student_id
           JOIN payment_orders later_order ON later_order.id = other.order_id
             AND later_order.environment = c.environment AND later_order.student_id = c.student_id
           WHERE other_item.student_id = c.student_id AND other_item.monitor_id = c.monitor_id
             AND other.id <> c.paid_subscription_id AND later_order.created_at > c.order_created_at
             AND (
               other.access_revocation_reason IN ('REFUND', 'CHARGEBACK')
               OR EXISTS (
                 SELECT 1 FROM payment_charges other_charge
                 WHERE other_charge.subscription_id = other.id AND other_charge.environment = c.environment
                   AND other_charge.status IN ('REFUNDED', 'PARTIALLY_REFUNDED', 'CHARGEBACK', 'CHARGEBACK_REVERSAL_PENDING')
               )
             )
         ) AS later_distinct_purchase_reversed
  FROM candidates c
)
SELECT environment, as_of, enrollment_id, student_id, monitor_id, enrollment_updated_at,
       removed_item_id, removed_subscription_id, removed_revocation_reason,
       paid_item_id, paid_subscription_id, paid_order_id, supporting_charge_id, paid_at,
       current_period_start, current_period_end, verified_paid_start, verified_paid_end, candidate_count,
       adverse_same_subscription, later_distinct_purchase_reversed,
       CASE
         WHEN adverse_same_subscription THEN 'REVIEW_SAME_SUBSCRIPTION_REVERSAL'
         WHEN supporting_charge_id IS NULL THEN 'REVIEW_MISSING_CHARGE_PROOF'
         WHEN later_distinct_purchase_reversed THEN 'REVIEW_LATER_DISTINCT_REVERSAL'
         WHEN candidate_count > 1 THEN 'REVIEW_MULTIPLE_PAID_ITEMS'
         WHEN removed_item_id = paid_item_id THEN 'REVIEW_ALREADY_LINKED'
         ELSE 'CANDIDATE_FOR_APPROVAL'
       END AS classification
FROM evidence
ORDER BY enrollment_id, current_period_end DESC, paid_item_id;

ROLLBACK;
