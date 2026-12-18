-- AlterTable
ALTER TABLE "sponsored_seat_batches" ADD COLUMN     "renewal_order_id" UUID;

-- CreateTable
CREATE TABLE "sponsored_renewal_orders" (
    "id" UUID NOT NULL,
    "teacher_id" UUID NOT NULL,
    "environment" TEXT NOT NULL DEFAULT 'SANDBOX',
    "billing_interval" TEXT NOT NULL,
    "billing_type" TEXT NOT NULL,
    "service_months" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "currency" TEXT NOT NULL DEFAULT 'BRL',
    "total_amount_cents" INTEGER NOT NULL,
    "external_reference" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "request_fingerprint" TEXT NOT NULL,
    "provider_checkout_id" TEXT,
    "checkout_url" TEXT,
    "checkout_expires_at" TIMESTAMP(3),
    "provider_payment_id" TEXT,
    "paid_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sponsored_renewal_orders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "sponsored_renewal_orders_teacher_id_status_created_at_idx" ON "sponsored_renewal_orders"("teacher_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sponsored_renewal_orders_environment_external_reference_key" ON "sponsored_renewal_orders"("environment", "external_reference");

-- CreateIndex
CREATE UNIQUE INDEX "sponsored_renewal_orders_environment_provider_checkout_id_key" ON "sponsored_renewal_orders"("environment", "provider_checkout_id");

-- CreateIndex
CREATE UNIQUE INDEX "sponsored_renewal_orders_environment_provider_payment_id_key" ON "sponsored_renewal_orders"("environment", "provider_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "sponsored_renewal_orders_teacher_id_idempotency_key_key" ON "sponsored_renewal_orders"("teacher_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "sponsored_seat_batches_renewal_order_id_idx" ON "sponsored_seat_batches"("renewal_order_id");

-- AddForeignKey
ALTER TABLE "sponsored_seat_batches" ADD CONSTRAINT "sponsored_seat_batches_renewal_order_id_fkey" FOREIGN KEY ("renewal_order_id") REFERENCES "sponsored_renewal_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sponsored_renewal_orders" ADD CONSTRAINT "sponsored_renewal_orders_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "teachers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

