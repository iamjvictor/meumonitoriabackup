ALTER TABLE video_courses ADD COLUMN IF NOT EXISTS subject_id UUID NULL;
ALTER TABLE video_course_modules ADD COLUMN IF NOT EXISTS subject_id UUID NULL;

DO $$ BEGIN
  ALTER TABLE video_courses ADD CONSTRAINT video_courses_subject_id_fkey
    FOREIGN KEY (subject_id) REFERENCES monitor_subjects(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE video_course_modules ADD CONSTRAINT video_course_modules_subject_id_fkey
    FOREIGN KEY (subject_id) REFERENCES monitor_subjects(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS video_courses_subject_id_idx ON video_courses(subject_id);
CREATE INDEX IF NOT EXISTS video_course_modules_subject_id_idx ON video_course_modules(subject_id);
