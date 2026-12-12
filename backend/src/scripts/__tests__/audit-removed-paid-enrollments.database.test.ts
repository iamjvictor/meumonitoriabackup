import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';

const url = process.env.PAYMENTS_TEST_DATABASE_URL;
const canRun = url !== undefined && url === process.env.DATABASE_URL
  && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname)
  && new URL(url).pathname.startsWith('/mm_asaas_flow_test');

test('auditoria somente leitura separa estornos, ausência de cobrança, período vencido e ambientes', { skip: !canRun }, async () => {
  const script = await readFile(new URL('../sql/audit-removed-paid-enrollments.sql', import.meta.url), 'utf8');
  const query = script.slice(script.indexOf('WITH params'), script.lastIndexOf('ROLLBACK;'))
    .replaceAll(":'payments_env'", '$1::text');
  // CTEs shadow the real tables for this statement. No fixtures are written to the database.
  const cases = `
    cases(id, scenario, environment) AS (VALUES
      (1, 'confirmed', 'SANDBOX'),
      (2, 'later_distinct_refund', 'SANDBOX'),
      (3, 'same_subscription_refund', 'SANDBOX'),
      (4, 'missing_charge', 'SANDBOX'),
      (5, 'expired', 'SANDBOX'),
      (6, 'confirmed', 'PRODUCTION'),
      (7, 'unconfirmed', 'SANDBOX'),
      (8, 'revoked_subscription', 'SANDBOX')
    ),
    moment AS (SELECT CURRENT_TIMESTAMP AT TIME ZONE 'UTC' AS now),
    student_enrollments AS (
      SELECT id, id AS student_id, id AS monitor_id, 'REMOVED' AS status,
             id * 10 + 2 AS payment_subscription_item_id, now AS updated_at FROM cases CROSS JOIN moment
    ),
    payment_subscription_items AS (
      SELECT id * 10 + version AS id, id AS student_id, id AS monitor_id, id AS teacher_id,
             id * 10 + version AS subscription_id, id * 10 + version AS order_item_id,
             CASE WHEN version = 1 THEN 'ACTIVE' ELSE 'CANCELLED' END AS status
      FROM cases CROSS JOIN (VALUES (1), (2)) entry(version)
    ),
    payment_subscriptions AS (
      SELECT id * 10 + version AS id, id AS student_id, id * 10 + version AS order_id, environment,
             CASE WHEN version = 1 THEN 'ACTIVE' ELSE 'CANCELLED' END AS status,
             CASE WHEN (version = 2 AND scenario = 'later_distinct_refund') OR scenario = 'revoked_subscription'
                  THEN 'REFUND' END AS access_revocation_reason,
             now - interval '10 days' AS current_period_start,
             CASE WHEN scenario = 'expired' THEN now ELSE now + interval '10 days' END AS current_period_end
      FROM cases CROSS JOIN moment CROSS JOIN (VALUES (1), (2)) entry(version)
    ),
    payment_orders AS (
      SELECT id * 10 + version AS id, id AS student_id, environment, 1000 AS gross_cents,
             CASE WHEN scenario = 'unconfirmed' THEN 'PENDING' ELSE 'PAYMENT_CONFIRMED' END AS status,
             now - (CASE WHEN scenario = 'later_distinct_refund' AND version = 2 THEN 4 ELSE 10 END) * interval '1 day' AS created_at
      FROM cases CROSS JOIN moment CROSS JOIN (VALUES (1), (2)) entry(version)
    ),
    payment_order_items AS (
      SELECT id * 10 + version AS id, id * 10 + version AS order_id, id AS monitor_id, id AS teacher_id
      FROM cases CROSS JOIN (VALUES (1), (2)) entry(version)
    ),
    payment_charges AS (
      SELECT id AS id, id * 10 + 1 AS subscription_id, environment, 'CONFIRMED' AS status, 1000 AS gross_cents,
             now - interval '10 days' AS confirmed_at, NULL::timestamp AS received_at,
             now - interval '10 days' AS service_period_start, now + interval '10 days' AS service_period_end,
             now - interval '10 days' AS last_provider_event_at, now - interval '10 days' AS updated_at
      FROM cases CROSS JOIN moment WHERE scenario <> 'missing_charge'
      UNION ALL
      SELECT 31, 31, 'SANDBOX', 'REFUNDED', 1000, now - interval '10 days', NULL::timestamp,
             now - interval '10 days', now + interval '10 days', now - interval '2 days', now - interval '2 days'
      FROM moment
    ),
  `;
  const pgClient = new pg.Client({ connectionString: url });
  await pgClient.connect();
  try {
    await pgClient.query('BEGIN READ ONLY');
    const sql = query.replace('WITH params', `WITH ${cases} params`);
    const summarize = (rows: Array<{ student_id: number; classification: string }>) => rows.map(({ student_id, classification }) => [student_id, classification]);
    assert.deepEqual(summarize((await pgClient.query(sql, ['SANDBOX'])).rows), [
      [1, 'CANDIDATE_FOR_APPROVAL'],
      [2, 'REVIEW_LATER_DISTINCT_REVERSAL'],
      [3, 'REVIEW_SAME_SUBSCRIPTION_REVERSAL'],
      [4, 'REVIEW_MISSING_CHARGE_PROOF'],
    ]);
    assert.deepEqual(summarize((await pgClient.query(sql, ['PRODUCTION'])).rows), [[6, 'CANDIDATE_FOR_APPROVAL']]);
    assert.deepEqual((await pgClient.query(sql, ['OTHER'])).rows, []);
  } finally {
    await pgClient.query('ROLLBACK');
    await pgClient.end();
  }
});
