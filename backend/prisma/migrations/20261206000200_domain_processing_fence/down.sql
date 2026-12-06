DROP INDEX IF EXISTS monitor_documents_processing_token_idx;
DROP INDEX IF EXISTS weekly_simulations_processing_token_idx;
DROP INDEX IF EXISTS question_bank_materialization_runs_processing_token_idx;
ALTER TABLE monitor_documents DROP COLUMN IF EXISTS processing_token_at, DROP COLUMN IF EXISTS processing_token;
ALTER TABLE weekly_simulations DROP COLUMN IF EXISTS processing_token_at, DROP COLUMN IF EXISTS processing_token;
ALTER TABLE question_bank_materialization_runs DROP COLUMN IF EXISTS processing_token_at, DROP COLUMN IF EXISTS processing_token;
