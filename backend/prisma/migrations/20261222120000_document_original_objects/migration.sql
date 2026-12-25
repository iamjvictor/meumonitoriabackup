-- Aditiva: tabela nova, sem alterar nenhuma existente. Nada a migrar nem a preencher.
-- CreateTable
CREATE TABLE "document_original_objects" (
    "document_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "object_key" TEXT NOT NULL,
    "generation" BIGINT NOT NULL,
    "size_bytes" BIGINT NOT NULL,
    "sha256" TEXT,
    "crc32c" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_original_objects_pkey" PRIMARY KEY ("document_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "document_original_objects_bucket_object_key_key" ON "document_original_objects"("bucket", "object_key");

-- AddForeignKey
ALTER TABLE "document_original_objects" ADD CONSTRAINT "document_original_objects_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "monitor_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Só o backend acessa: sem política, as chaves públicas do Supabase não leem nem gravam.
ALTER TABLE "document_original_objects" ENABLE ROW LEVEL SECURITY;
