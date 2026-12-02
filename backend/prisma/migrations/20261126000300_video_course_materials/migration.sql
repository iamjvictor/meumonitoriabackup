CREATE TABLE "video_course_materials" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "course_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "file_name" TEXT NOT NULL,
  "mime_type" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "storage_key" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "video_course_materials_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "video_course_materials_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "video_courses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "video_course_materials_kind_check" CHECK ("kind" IN ('IMAGE', 'SLIDES', 'PDF')),
  CONSTRAINT "video_course_materials_size_bytes_check" CHECK ("size_bytes" > 0 AND "size_bytes" <= 52428800)
);

CREATE UNIQUE INDEX "video_course_materials_storage_key_key" ON "video_course_materials"("storage_key");
CREATE INDEX "video_course_materials_course_id_created_at_idx" ON "video_course_materials"("course_id", "created_at");
