-- Aditiva: tabela nova, sem backfill, sem apagar dados. Progresso do aluno por aula (uma linha por aluno+aula).
CREATE TABLE IF NOT EXISTS video_course_lesson_progress (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  course_id uuid NOT NULL REFERENCES video_courses(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES video_course_lessons(id) ON DELETE CASCADE,
  position_seconds double precision NOT NULL DEFAULT 0,
  watched_seconds double precision NOT NULL DEFAULT 0,
  last_heartbeat_at timestamp(3) NULL,
  completed_at timestamp(3) NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  CONSTRAINT video_course_lesson_progress_values_check CHECK (position_seconds >= 0 AND watched_seconds >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS video_course_lesson_progress_student_id_lesson_id_key ON video_course_lesson_progress (student_id, lesson_id);
CREATE INDEX IF NOT EXISTS video_course_lesson_progress_student_id_course_id_idx ON video_course_lesson_progress (student_id, course_id);
