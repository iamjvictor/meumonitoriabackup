ALTER TABLE monitor_documents ADD COLUMN IF NOT EXISTS processing_token TEXT NULL;
ALTER TABLE monitor_documents ADD COLUMN IF NOT EXISTS processing_token_at TIMESTAMP(3) NULL;
CREATE INDEX IF NOT EXISTS monitor_documents_processing_token_idx ON monitor_documents (processing_token) WHERE processing_token IS NOT NULL;

ALTER TABLE weekly_simulations ADD COLUMN IF NOT EXISTS processing_token TEXT NULL;
ALTER TABLE weekly_simulations ADD COLUMN IF NOT EXISTS processing_token_at TIMESTAMP(3) NULL;
CREATE INDEX IF NOT EXISTS weekly_simulations_processing_token_idx ON weekly_simulations (processing_token) WHERE processing_token IS NOT NULL;

ALTER TABLE question_bank_materialization_runs ADD COLUMN IF NOT EXISTS processing_token TEXT NULL;
ALTER TABLE question_bank_materialization_runs ADD COLUMN IF NOT EXISTS processing_token_at TIMESTAMP(3) NULL;
CREATE INDEX IF NOT EXISTS question_bank_materialization_runs_processing_token_idx ON question_bank_materialization_runs (processing_token) WHERE processing_token IS NOT NULL;
