-- Confiança OCR e revisão por trecho (spec 2026-11-30-ocr-confidence-review): migração aditiva.
ALTER TYPE "ChunkStatus" ADD VALUE 'REVIEW_REQUIRED';

CREATE TABLE "knowledge_content_review_issues" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "chunk_id" UUID NOT NULL,
    "page_number" INTEGER NOT NULL,
    "external_index" INTEGER NOT NULL,
    "element_type" TEXT NOT NULL,
    "issue_code" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
    "min_confidence" DOUBLE PRECISION NOT NULL,
    "review_threshold" DOUBLE PRECISION NOT NULL,
    "text_sha256" VARCHAR(64),
    "line_refs" JSONB,
    "provenance" JSONB NOT NULL,
    "decided_at" TIMESTAMP(3),
    "decided_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "knowledge_content_review_issues_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "knowledge_content_review_issues_generation_id_status_idx" ON "knowledge_content_review_issues"("generation_id", "status");
CREATE INDEX "knowledge_content_review_issues_chunk_id_idx" ON "knowledge_content_review_issues"("chunk_id");

ALTER TABLE "knowledge_content_review_issues"
    ADD CONSTRAINT "knowledge_content_review_issues_generation_id_document_id_fkey"
    FOREIGN KEY ("generation_id", "document_id")
    REFERENCES "knowledge_document_generations"("id", "document_id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "knowledge_content_review_issues"
    ADD CONSTRAINT "knowledge_content_review_issues_chunk_id_fkey"
    FOREIGN KEY ("chunk_id")
    REFERENCES "document_chunks"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
