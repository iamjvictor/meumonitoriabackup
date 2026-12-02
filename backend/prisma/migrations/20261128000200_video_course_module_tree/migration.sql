ALTER TABLE "video_course_modules" ADD COLUMN "parent_id" UUID;
CREATE INDEX "video_course_modules_parent_id_idx" ON "video_course_modules"("parent_id");
ALTER TABLE "video_course_modules" ADD CONSTRAINT "video_course_modules_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "video_course_modules"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
