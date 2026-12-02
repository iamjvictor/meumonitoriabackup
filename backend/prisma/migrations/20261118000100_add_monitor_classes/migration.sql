CREATE TABLE "monitor_classes" (
  "id" UUID NOT NULL,
  "monitor_id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "archived_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "monitor_classes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "monitor_classes_monitor_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "monitor_classes_monitor_id_id_key" ON "monitor_classes"("monitor_id", "id");
CREATE UNIQUE INDEX "monitor_classes_monitor_id_name_key" ON "monitor_classes"("monitor_id", "name");
CREATE INDEX "monitor_classes_monitor_id_archived_at_idx" ON "monitor_classes"("monitor_id", "archived_at");

CREATE TABLE "monitor_class_members" (
  "id" UUID NOT NULL,
  "monitor_id" UUID NOT NULL,
  "class_id" UUID NOT NULL,
  "email_normalized" TEXT NOT NULL,
  "student_id" UUID,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "monitor_class_members_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "monitor_class_members_monitor_id_class_id_fkey" FOREIGN KEY ("monitor_id", "class_id") REFERENCES "monitor_classes"("monitor_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "monitor_class_members_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "monitor_class_members_monitor_id_email_normalized_key" ON "monitor_class_members"("monitor_id", "email_normalized");
CREATE INDEX "monitor_class_members_class_id_idx" ON "monitor_class_members"("class_id");
CREATE INDEX "monitor_class_members_student_id_idx" ON "monitor_class_members"("student_id");

ALTER TABLE "sponsored_seat_batches" ADD COLUMN "class_id" UUID;
CREATE INDEX "sponsored_seat_batches_class_id_idx" ON "sponsored_seat_batches"("class_id");
ALTER TABLE "sponsored_seat_batches" ADD CONSTRAINT "sponsored_seat_batches_monitor_id_class_id_fkey" FOREIGN KEY ("monitor_id", "class_id") REFERENCES "monitor_classes"("monitor_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
