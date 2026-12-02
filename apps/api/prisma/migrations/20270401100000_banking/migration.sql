-- CreateEnum
CREATE TYPE "BankProvider" AS ENUM ('EQUITY_STUB', 'MPESA_DARAJA');

-- CreateEnum
CREATE TYPE "BankEnvironment" AS ENUM ('SANDBOX', 'PRODUCTION');

-- CreateEnum
CREATE TYPE "BankTransferStatus" AS ENUM ('SUBMITTED', 'PAID', 'FAILED');

-- CreateEnum
CREATE TYPE "BankTransferSource" AS ENUM ('AP_PAYMENT_ITEM', 'PAY_RUN_ITEM');

-- CreateTable
CREATE TABLE "bk_connections" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "provider" "BankProvider" NOT NULL,
    "environment" "BankEnvironment" NOT NULL DEFAULT 'SANDBOX',
    "short_code" TEXT,
    "initiator_name" TEXT,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "secrets_cipher" TEXT,
    "callback_token_hash" TEXT,
    "c2b_registered_at" TIMESTAMPTZ(6),
    "last_polled_at" TIMESTAMPTZ(6),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "bk_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bk_transfers" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "source_type" "BankTransferSource" NOT NULL,
    "source_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "payee" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "status" "BankTransferStatus" NOT NULL DEFAULT 'SUBMITTED',
    "provider_ref" TEXT,
    "receipt" TEXT,
    "failure_reason" TEXT,
    "last_error" TEXT,
    "value_date" DATE,
    "submitted_by" UUID NOT NULL,
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "applied_at" TIMESTAMPTZ(6),
    "apply_error" TEXT,

    CONSTRAINT "bk_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bk_mpesa_c2b" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "trans_id" TEXT NOT NULL,
    "paid_at" TIMESTAMPTZ(6) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "short_code" TEXT NOT NULL,
    "bill_ref" TEXT,
    "msisdn_masked" TEXT,
    "payer_name" TEXT,
    "transaction_type" TEXT,
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bk_mpesa_c2b_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bk_connections_bank_account_id_key" ON "bk_connections"("bank_account_id");

-- CreateIndex
CREATE UNIQUE INDEX "bk_connections_callback_token_hash_key" ON "bk_connections"("callback_token_hash");

-- CreateIndex
CREATE INDEX "bk_connections_company_id_idx" ON "bk_connections"("company_id");

-- CreateIndex
CREATE INDEX "bk_transfers_connection_id_status_idx" ON "bk_transfers"("connection_id", "status");

-- CreateIndex
CREATE INDEX "bk_transfers_run_id_idx" ON "bk_transfers"("run_id");

-- CreateIndex
CREATE INDEX "bk_transfers_status_applied_at_idx" ON "bk_transfers"("status", "applied_at");

-- CreateIndex
CREATE UNIQUE INDEX "bk_transfers_source_type_source_id_key" ON "bk_transfers"("source_type", "source_id");

-- CreateIndex
CREATE UNIQUE INDEX "bk_mpesa_c2b_trans_id_key" ON "bk_mpesa_c2b"("trans_id");

-- CreateIndex
CREATE INDEX "bk_mpesa_c2b_company_id_paid_at_idx" ON "bk_mpesa_c2b"("company_id", "paid_at");

-- AddForeignKey
ALTER TABLE "bk_transfers" ADD CONSTRAINT "bk_transfers_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "bk_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bk_mpesa_c2b" ADD CONSTRAINT "bk_mpesa_c2b_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "bk_connections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written constraints
ALTER TABLE "bk_connections" ADD CONSTRAINT "bk_connections_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "bk_connections" ADD CONSTRAINT "bk_connections_bank_account_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "cb_bank_accounts"("id");
ALTER TABLE "bk_connections" ADD CONSTRAINT "bk_connections_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id");
ALTER TABLE "bk_transfers" ADD CONSTRAINT "bk_transfers_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "bk_transfers" ADD CONSTRAINT "bk_transfers_submitted_by_fkey" FOREIGN KEY ("submitted_by") REFERENCES "users"("id");
ALTER TABLE "bk_transfers" ADD CONSTRAINT "bk_transfers_amount_check" CHECK ("amount" > 0);
ALTER TABLE "bk_transfers" ADD CONSTRAINT "bk_transfers_result_check" CHECK ("status" <> 'PAID' OR "receipt" IS NOT NULL);
ALTER TABLE "bk_mpesa_c2b" ADD CONSTRAINT "bk_mpesa_c2b_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "bk_mpesa_c2b" ADD CONSTRAINT "bk_mpesa_c2b_amount_check" CHECK ("amount" > 0);
