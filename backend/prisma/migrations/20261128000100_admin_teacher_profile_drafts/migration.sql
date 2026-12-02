CREATE TABLE "admin_teacher_profile_drafts" (
  "id" UUID NOT NULL,
  "name" VARCHAR(180) NOT NULL,
  "slug" VARCHAR(100) NOT NULL,
  "bio" VARCHAR(1000),
  "phone" VARCHAR(32),
  "source_url" VARCHAR(2048),
  "logo_source_url" VARCHAR(2048),
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "admin_teacher_profile_drafts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "admin_teacher_profile_drafts_slug_key" ON "admin_teacher_profile_drafts"("slug");
ALTER TABLE "admin_teacher_profile_drafts" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "admin_teacher_profile_drafts" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE "admin_teacher_profile_drafts" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE "admin_teacher_profile_drafts" FROM authenticated;
  END IF;
END $$;
