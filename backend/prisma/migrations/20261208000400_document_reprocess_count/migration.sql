-- Contador de reprocessamentos manuais por documento (limite configurável por DOCUMENT_REPROCESS_LIMIT). Aditiva.
-- ADD COLUMN com DEFAULT constante é só metadado; o CHECK entra NOT VALID e é validado depois (lock leve), sem varrer a tabela sob ACCESS EXCLUSIVE.
ALTER TABLE monitor_documents ADD COLUMN IF NOT EXISTS reprocess_count INTEGER NOT NULL DEFAULT 0;

DO $$ BEGIN
  ALTER TABLE monitor_documents ADD CONSTRAINT monitor_documents_reprocess_count_check CHECK (reprocess_count >= 0) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE monitor_documents VALIDATE CONSTRAINT monitor_documents_reprocess_count_check;
