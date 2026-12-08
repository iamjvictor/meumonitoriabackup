-- Identidade da 1ª cobrança da assinatura no Asaas, usada para decidir entre e-mail de compra e de renovação. Aditiva.
ALTER TABLE payment_subscriptions ADD COLUMN IF NOT EXISTS first_charge_payment_id VARCHAR(64);
