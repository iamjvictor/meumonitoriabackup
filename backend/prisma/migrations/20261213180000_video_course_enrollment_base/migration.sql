-- Aditiva: 2 colunas nulas; sem backfill, sem apagar dados.
ALTER TABLE video_course_enrollments ADD COLUMN IF NOT EXISTS base_source text NULL;
ALTER TABLE video_course_enrollments ADD COLUMN IF NOT EXISTS base_ends_at timestamp(3) NULL;
