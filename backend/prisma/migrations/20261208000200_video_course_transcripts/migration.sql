-- Aditiva. Transcrição por vídeo/versão (Speech-to-Text v2); idempotente para convivir com schemas gerados do schema.prisma.

-- CreateTable
CREATE TABLE IF NOT EXISTS "video_course_transcripts" (
    "id" UUID NOT NULL,
    "video_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'pt-BR',
    "status" TEXT NOT NULL DEFAULT 'PROCESSING',
    "index_status" TEXT NOT NULL DEFAULT 'PENDING',
    "provider" TEXT,
    "model" TEXT,
    "full_text" TEXT,
    "segments" JSONB,
    "duration_sec" DOUBLE PRECISION,
    "cost_estimate" DOUBLE PRECISION,
    "error_code" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "video_course_transcripts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "video_course_transcripts_video_id_version_key" ON "video_course_transcripts"("video_id", "version");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "video_course_transcripts" ADD CONSTRAINT "video_course_transcripts_video_id_fkey" FOREIGN KEY ("video_id") REFERENCES "video_course_videos"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
