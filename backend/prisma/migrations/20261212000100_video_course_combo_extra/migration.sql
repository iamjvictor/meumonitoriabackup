-- Aditiva e idempotente: coluna nula, sem backfill, sem apagar dados.
ALTER TABLE video_courses ADD COLUMN IF NOT EXISTS combo_extra_annual_cents INTEGER NULL;

DO $$ BEGIN
  ALTER TABLE video_courses ADD CONSTRAINT video_courses_combo_extra_annual_cents_check
    CHECK (combo_extra_annual_cents IS NULL OR combo_extra_annual_cents >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
