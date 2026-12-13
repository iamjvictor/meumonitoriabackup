-- Aditiva: tabela nova + 2 colunas em video_course_enrollments (source default 'MANUAL' preserva as concessões existentes). Sem backfill, sem apagar dados.
CREATE TABLE IF NOT EXISTS video_course_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE RESTRICT,
  course_id uuid NOT NULL REFERENCES video_courses(id) ON DELETE RESTRICT,
  monitor_id uuid NULL,
  teacher_id uuid NOT NULL,
  environment text NOT NULL DEFAULT 'SANDBOX',
  kind text NOT NULL,
  billing_interval text NOT NULL,
  service_months integer NOT NULL,
  status text NOT NULL DEFAULT 'PENDING',
  gross_cents integer NOT NULL,
  teacher_cents integer NOT NULL,
  platform_cents integer NOT NULL,
  split_percentage numeric(7,4) NOT NULL,
  split_wallet_id text NULL,
  external_reference text NOT NULL,
  idempotency_key text NOT NULL,
  request_fingerprint text NOT NULL,
  provider_checkout_id text NULL,
  checkout_url text NULL,
  provider_payment_id text NULL,
  last_event_at timestamp(3) NULL,
  paid_at timestamp(3) NULL,
  cancelled_at timestamp(3) NULL,
  refunded_at timestamp(3) NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  CONSTRAINT video_course_purchases_kind_check CHECK (kind IN ('COURSE','COMBO')),
  CONSTRAINT video_course_purchases_interval_check CHECK (billing_interval IN ('MONTHLY','ANNUAL')),
  CONSTRAINT video_course_purchases_amounts_check CHECK (gross_cents > 0 AND teacher_cents >= 0 AND platform_cents >= 0 AND teacher_cents + platform_cents = gross_cents)
);
CREATE UNIQUE INDEX IF NOT EXISTS video_course_purchases_environment_external_reference_key ON video_course_purchases (environment, external_reference);
CREATE UNIQUE INDEX IF NOT EXISTS video_course_purchases_student_id_idempotency_key_key ON video_course_purchases (student_id, idempotency_key);
CREATE INDEX IF NOT EXISTS video_course_purchases_student_id_status_idx ON video_course_purchases (student_id, status);
CREATE INDEX IF NOT EXISTS video_course_purchases_course_id_status_idx ON video_course_purchases (course_id, status);
CREATE INDEX IF NOT EXISTS video_course_purchases_provider_payment_id_idx ON video_course_purchases (provider_payment_id);
CREATE INDEX IF NOT EXISTS video_course_purchases_provider_checkout_id_idx ON video_course_purchases (provider_checkout_id);

ALTER TABLE video_course_enrollments ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'MANUAL';
ALTER TABLE video_course_enrollments ADD COLUMN IF NOT EXISTS purchase_id uuid NULL;
CREATE UNIQUE INDEX IF NOT EXISTS video_course_enrollments_purchase_id_key ON video_course_enrollments (purchase_id);
DO $$ BEGIN
  ALTER TABLE video_course_enrollments ADD CONSTRAINT video_course_enrollments_purchase_id_fkey
    FOREIGN KEY (purchase_id) REFERENCES video_course_purchases(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Renovação mensal idempotente + vínculo do combo com o pedido do monitor.
ALTER TABLE video_course_purchases ADD COLUMN IF NOT EXISTS provider_subscription_id text NULL;
ALTER TABLE video_course_purchases ADD COLUMN IF NOT EXISTS cancel_at_period_end boolean NOT NULL DEFAULT false;
ALTER TABLE video_course_purchases ADD COLUMN IF NOT EXISTS payment_order_id uuid NULL;
CREATE UNIQUE INDEX IF NOT EXISTS video_course_purchases_payment_order_id_key ON video_course_purchases (payment_order_id);
CREATE TABLE IF NOT EXISTS video_course_purchase_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id uuid NOT NULL REFERENCES video_course_purchases(id) ON DELETE CASCADE,
  environment text NOT NULL,
  provider_payment_id text NOT NULL,
  status text NOT NULL DEFAULT 'CONFIRMED',
  period_start timestamp(3) NOT NULL,
  period_end timestamp(3) NOT NULL,
  granted_access boolean NOT NULL DEFAULT true,
  occurred_at timestamp(3) NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS vcpp_environment_provider_payment_id_key ON video_course_purchase_payments (environment, provider_payment_id);
CREATE INDEX IF NOT EXISTS vcpp_purchase_id_idx ON video_course_purchase_payments (purchase_id);
