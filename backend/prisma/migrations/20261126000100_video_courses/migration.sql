CREATE TABLE "video_courses" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "teacher_id" UUID NOT NULL,
  "monitor_id" UUID,
  "title" TEXT NOT NULL DEFAULT 'Novo curso',
  "description" TEXT,
  "cover_key" TEXT,
  "price_cents" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "video_courses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_courses_price_cents_check" CHECK ("price_cents" >= 0),
  CONSTRAINT "video_courses_status_check" CHECK ("status" IN ('DRAFT', 'PUBLISHED')),
  CONSTRAINT "video_courses_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_courses_monitor_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "video_courses_teacher_id_status_updated_at_idx" ON "video_courses"("teacher_id", "status", "updated_at");
CREATE INDEX "video_courses_monitor_id_idx" ON "video_courses"("monitor_id");

CREATE TABLE "video_course_modules" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "course_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "position" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "video_course_modules_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_course_modules_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "video_courses"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "video_course_modules_course_id_position_key" ON "video_course_modules"("course_id", "position");
CREATE INDEX "video_course_modules_course_id_idx" ON "video_course_modules"("course_id");

CREATE TABLE "video_course_lessons" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "module_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "duration_seconds" INTEGER,
  "position" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "video_course_lessons_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_course_lessons_duration_seconds_check" CHECK ("duration_seconds" IS NULL OR "duration_seconds" > 0),
  CONSTRAINT "video_course_lessons_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "video_course_modules"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "video_course_lessons_module_id_position_key" ON "video_course_lessons"("module_id", "position");
CREATE INDEX "video_course_lessons_module_id_idx" ON "video_course_lessons"("module_id");

CREATE TABLE "video_course_videos" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "lesson_id" UUID NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "storage_key" TEXT NOT NULL,
  "upload_status" TEXT NOT NULL DEFAULT 'PENDING',
  "processing_status" TEXT NOT NULL DEFAULT 'NOT_QUEUED',
  "content_type" TEXT NOT NULL,
  "file_name" TEXT NOT NULL,
  "size_bytes" BIGINT,
  "output_key" TEXT,
  "etag" TEXT,
  "upload_expires_at" TIMESTAMP(3) NOT NULL,
  "error_code" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "video_course_videos_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_course_videos_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "video_course_lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_course_videos_upload_status_check" CHECK ("upload_status" IN ('PENDING', 'UPLOADING', 'UPLOADED', 'EXPIRED', 'FAILED')),
  CONSTRAINT "video_course_videos_processing_status_check" CHECK ("processing_status" IN ('NOT_QUEUED', 'QUEUED', 'PROCESSING', 'READY', 'FAILED')),
  CONSTRAINT "video_course_videos_size_bytes_check" CHECK ("size_bytes" IS NULL OR "size_bytes" > 0)
);
CREATE UNIQUE INDEX "video_course_videos_storage_key_key" ON "video_course_videos"("storage_key");
CREATE UNIQUE INDEX "video_course_videos_lesson_id_version_key" ON "video_course_videos"("lesson_id", "version");
CREATE UNIQUE INDEX "video_course_videos_output_key_key" ON "video_course_videos"("output_key");
CREATE INDEX "video_course_videos_lesson_id_created_at_idx" ON "video_course_videos"("lesson_id", "created_at");
CREATE INDEX "video_course_videos_upload_status_processing_status_idx" ON "video_course_videos"("upload_status", "processing_status");

CREATE TABLE "video_course_processing_jobs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "video_id" UUID NOT NULL,
  "idempotency_key" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "provider_job_id" TEXT,
  "available_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "locked_at" TIMESTAMP(3),
  "error_code" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "completed_at" TIMESTAMP(3),
  CONSTRAINT "video_course_processing_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_course_processing_jobs_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "video_course_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_course_processing_jobs_status_check" CHECK ("status" IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED')),
  CONSTRAINT "video_course_processing_jobs_attempts_check" CHECK ("attempts" >= 0)
);
CREATE UNIQUE INDEX "video_course_processing_jobs_idempotency_key_key" ON "video_course_processing_jobs"("idempotency_key");
CREATE UNIQUE INDEX "video_course_processing_jobs_provider_job_id_key" ON "video_course_processing_jobs"("provider_job_id");
CREATE UNIQUE INDEX "video_course_processing_jobs_video_id_key" ON "video_course_processing_jobs"("video_id");
CREATE INDEX "video_course_processing_jobs_status_available_at_idx" ON "video_course_processing_jobs"("status", "available_at");
