-- Aditiva: marca trechos com padrão de prompt injection na ingestão (R3). Sem backfill, nada é apagado.
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS injection_suspicious boolean NOT NULL DEFAULT false;
ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS injection_rule text NULL;
