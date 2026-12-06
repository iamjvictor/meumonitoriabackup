-- Contador de reprocessamentos manuais por documento (limite configurável por DOCUMENT_REPROCESS_LIMIT). Aditiva.
ALTER TABLE monitor_documents ADD COLUMN IF NOT EXISTS reprocess_count INTEGER NOT NULL DEFAULT 0;

DO $$ BEGIN
  ALTER TABLE monitor_documents ADD CONSTRAINT monitor_documents_reprocess_count_check CHECK (reprocess_count >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
