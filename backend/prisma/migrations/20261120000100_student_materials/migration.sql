CREATE TABLE "student_materials" (
  "id" UUID NOT NULL,
  "monitor_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "file_name" TEXT NOT NULL,
  "storage_path" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "student_materials_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "student_materials_monitor_id_fkey" FOREIGN KEY ("monitor_id") REFERENCES "monitors"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "student_materials_storage_path_key" ON "student_materials"("storage_path");
CREATE INDEX "student_materials_monitor_id_created_at_idx" ON "student_materials"("monitor_id", "created_at");
