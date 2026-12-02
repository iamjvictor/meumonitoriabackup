CREATE TABLE "video_course_enrollments" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "student_id" UUID NOT NULL,
  "course_id" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ACTIVE',
  "starts_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ends_at" TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "video_course_enrollments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_course_enrollments_status_check" CHECK ("status" IN ('ACTIVE', 'REVOKED')),
  CONSTRAINT "video_course_enrollments_window_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at"),
  CONSTRAINT "video_course_enrollments_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_course_enrollments_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "video_courses"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "video_course_enrollments_student_id_course_id_key" ON "video_course_enrollments"("student_id", "course_id");
CREATE INDEX "video_course_enrollments_student_id_status_idx" ON "video_course_enrollments"("student_id", "status");
CREATE INDEX "video_course_enrollments_course_id_status_idx" ON "video_course_enrollments"("course_id", "status");
