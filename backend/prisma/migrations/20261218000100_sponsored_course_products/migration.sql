-- AlterTable
ALTER TABLE "monitor_classes" ADD COLUMN     "course_id" UUID,
ALTER COLUMN "monitor_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "monitor_class_members" ADD COLUMN     "course_id" UUID,
ALTER COLUMN "monitor_id" DROP NOT NULL;

-- AlterTable
ALTER TABLE "sponsored_seat_batches" ADD COLUMN     "course_id" UUID,
ALTER COLUMN "monitor_id" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "monitor_classes_course_id_archived_at_idx" ON "monitor_classes"("course_id", "archived_at");

-- CreateIndex
CREATE UNIQUE INDEX "monitor_classes_course_id_id_key" ON "monitor_classes"("course_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "monitor_classes_course_id_name_key" ON "monitor_classes"("course_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "monitor_class_members_course_id_email_normalized_key" ON "monitor_class_members"("course_id", "email_normalized");

-- CreateIndex
CREATE INDEX "sponsored_seat_batches_course_id_status_idx" ON "sponsored_seat_batches"("course_id", "status");

-- AddForeignKey
ALTER TABLE "monitor_classes" ADD CONSTRAINT "monitor_classes_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "video_courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monitor_class_members" ADD CONSTRAINT "monitor_class_members_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "video_courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "monitor_class_members" ADD CONSTRAINT "monitor_class_members_course_id_class_id_fkey" FOREIGN KEY ("course_id", "class_id") REFERENCES "monitor_classes"("course_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsored_seat_batches" ADD CONSTRAINT "sponsored_seat_batches_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "video_courses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsored_seat_batches" ADD CONSTRAINT "sponsored_seat_batches_course_id_class_id_fkey" FOREIGN KEY ("course_id", "class_id") REFERENCES "monitor_classes"("course_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- Every class, membership, and purchase belongs to exactly one product.
ALTER TABLE "monitor_classes" ADD CONSTRAINT "monitor_classes_one_product"
  CHECK (num_nonnulls("monitor_id", "course_id") = 1);
ALTER TABLE "monitor_class_members" ADD CONSTRAINT "monitor_class_members_one_product"
  CHECK (num_nonnulls("monitor_id", "course_id") = 1);
ALTER TABLE "sponsored_seat_batches" ADD CONSTRAINT "sponsored_seat_batches_one_product"
  CHECK (num_nonnulls("monitor_id", "course_id") = 1);
