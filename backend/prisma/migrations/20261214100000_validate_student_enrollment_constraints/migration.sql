-- Valida as duas check constraints de student_enrollments que a migração 20260903000200 / 20260923000100 criou NOT VALID
-- e que hoje em produção seguem NOT VALID (convalidated = false). Os testes de integração de convite patrocinado
-- (sponsored-seat-integrity.database.qa.test.ts) exigem a constraint "student_enrollments_one_payment_bridge_check" validada.
-- Idempotente: cria a constraint se faltar (banco montado sem o histórico) e valida; validar o que já está validado não muda nada.
-- Segurança: leitura de produção em 14/12/2026 = 11 linhas, 0 violando as duas regras (VALIDATE só toma SHARE UPDATE EXCLUSIVE, sem bloquear leitura/escrita).
-- Rollback: ALTER TABLE "student_enrollments" DROP CONSTRAINT ... só se a constraint não existia; para voltar a NOT VALID não há comando (basta ignorar).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'student_enrollments'::regclass AND conname = 'student_enrollments_one_payment_bridge_check') THEN
    ALTER TABLE "student_enrollments"
      ADD CONSTRAINT "student_enrollments_one_payment_bridge_check"
      CHECK (("subscription_item_id" IS NOT NULL) OR ("payment_subscription_item_id" IS NOT NULL)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'student_enrollments'::regclass AND conname = 'student_enrollments_status_check') THEN
    ALTER TABLE "student_enrollments"
      ADD CONSTRAINT "student_enrollments_status_check"
      CHECK ("status" IN ('ACTIVE', 'PENDING_REMOVAL', 'REMOVED')) NOT VALID;
  END IF;
END $$;

ALTER TABLE "student_enrollments" VALIDATE CONSTRAINT "student_enrollments_one_payment_bridge_check";
ALTER TABLE "student_enrollments" VALIDATE CONSTRAINT "student_enrollments_status_check";
