-- Aditiva. Base do processamento de vídeo via Cloud Tasks + Cloud Run Job e da fonte restrita de transcrição.
-- Fence do vídeo (mesmo padrão de monitor_documents.processing_token).
ALTER TABLE "video_course_videos" ADD COLUMN IF NOT EXISTS "processing_token" TEXT;
ALTER TABLE "video_course_videos" ADD COLUMN IF NOT EXISTS "processing_token_at" TIMESTAMP(3);
-- Execução do Cloud Run Job disparada para a chave de disparo atual (dedupe do disparo).
ALTER TABLE "video_course_videos" ADD COLUMN IF NOT EXISTS "processing_dispatch_key" TEXT;
ALTER TABLE "video_course_videos" ADD COLUMN IF NOT EXISTS "processing_execution" TEXT;

-- Fonte de conhecimento vinda de curso: documento do monitor ligado ao curso/vídeo.
-- O RAG só devolve chunks desses documentos para alunos com matrícula ativa no curso (ou o professor dono).
ALTER TYPE "DocumentTag" ADD VALUE IF NOT EXISTS 'VIDEO_TRANSCRIPT';
ALTER TABLE "monitor_documents" ADD COLUMN IF NOT EXISTS "source_course_id" UUID REFERENCES "video_courses"("id") ON DELETE CASCADE;
ALTER TABLE "monitor_documents" ADD COLUMN IF NOT EXISTS "source_video_id" UUID REFERENCES "video_course_videos"("id") ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS "monitor_documents_source_course_id_idx" ON "monitor_documents" ("source_course_id");
CREATE UNIQUE INDEX IF NOT EXISTS "monitor_documents_source_video_id_key" ON "monitor_documents" ("source_video_id");
