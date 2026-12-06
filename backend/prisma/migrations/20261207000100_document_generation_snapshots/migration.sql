-- Aditiva: memoriza a saída do LLM por unidade de geração do documento (documento/chunk + hash do conteúdo).
-- Reentregas reutilizam o mesmo payload, então as chaves de questões (source_key) e flashcards (topic_id, front_hash)
-- saem idênticas e as restrições únicas existentes impedem duplicatas.
CREATE TABLE IF NOT EXISTS "document_generation_snapshots" (
  "stage" TEXT NOT NULL,
  "unit_key" TEXT NOT NULL,
  "content_hash" TEXT NOT NULL,
  "document_id" UUID REFERENCES "monitor_documents"("id") ON DELETE CASCADE,
  "payload" JSONB NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "document_generation_snapshots_pkey" PRIMARY KEY ("stage", "unit_key", "content_hash")
);
CREATE INDEX IF NOT EXISTS "document_generation_snapshots_document_id_idx" ON "document_generation_snapshots" ("document_id");
CREATE INDEX IF NOT EXISTS "document_generation_snapshots_created_at_idx" ON "document_generation_snapshots" ("created_at");
