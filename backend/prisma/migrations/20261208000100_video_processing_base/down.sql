DROP INDEX IF EXISTS "monitor_documents_source_video_id_key";
DROP INDEX IF EXISTS "monitor_documents_source_course_id_idx";
ALTER TABLE "monitor_documents" DROP COLUMN IF EXISTS "source_video_id";
ALTER TABLE "monitor_documents" DROP COLUMN IF EXISTS "source_course_id";
ALTER TABLE "video_course_videos" DROP COLUMN IF EXISTS "processing_execution";
ALTER TABLE "video_course_videos" DROP COLUMN IF EXISTS "processing_dispatch_key";
ALTER TABLE "video_course_videos" DROP COLUMN IF EXISTS "processing_token_at";
ALTER TABLE "video_course_videos" DROP COLUMN IF EXISTS "processing_token";
-- O valor VIDEO_TRANSCRIPT do enum DocumentTag não é removido (Postgres não suporta DROP VALUE).
