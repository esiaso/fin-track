-- CreateEnum
CREATE TYPE "FxRateStatus" AS ENUM ('DRAFT', 'APPROVED', 'SUPERSEDED', 'REJECTED');

-- CreateEnum
CREATE TYPE "FxRevaluationStatus" AS ENUM ('DRAFT', 'POSTED', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "ap_invoices" ADD COLUMN     "fx_rate" DECIMAL(20,10) NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "ar_invoices" ADD COLUMN     "fx_rate" DECIMAL(20,10) NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "ar_items" ADD COLUMN     "fx_rate" DECIMAL(20,10) NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "ar_remittances" ADD COLUMN     "fx_rate" DECIMAL(20,10) NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "cb_transfers" ADD COLUMN     "to_amount" DECIMAL(20,4);

-- CreateTable
CREATE TABLE "fx_rates" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "rate_date" DATE NOT NULL,
    "rate" DECIMAL(20,10) NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'MANUAL',
    "status" "FxRateStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "fx_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fx_revaluations" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "revaluation_no" TEXT NOT NULL,
    "as_of_date" DATE NOT NULL,
    "reversal_date" DATE NOT NULL,
    "status" "FxRevaluationStatus" NOT NULL DEFAULT 'DRAFT',
    "net_difference" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID,
    "reversal_journal_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "fx_revaluations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fx_revaluation_lines" (
    "id" UUID NOT NULL,
    "revaluation_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "foreign_balance" DECIMAL(20,4) NOT NULL,
    "book_base" DECIMAL(20,4) NOT NULL,
    "rate" DECIMAL(20,10) NOT NULL,
    "revalued_base" DECIMAL(20,4) NOT NULL,
    "difference" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "fx_revaluation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "fx_rates_company_id_currency_rate_date_idx" ON "fx_rates"("company_id", "currency", "rate_date");

-- CreateIndex
CREATE UNIQUE INDEX "fx_revaluations_journal_id_key" ON "fx_revaluations"("journal_id");

-- CreateIndex
CREATE UNIQUE INDEX "fx_revaluations_reversal_journal_id_key" ON "fx_revaluations"("reversal_journal_id");

-- CreateIndex
CREATE INDEX "fx_revaluations_company_id_as_of_date_idx" ON "fx_revaluations"("company_id", "as_of_date");

-- CreateIndex
CREATE UNIQUE INDEX "fx_revaluations_company_id_revaluation_no_key" ON "fx_revaluations"("company_id", "revaluation_no");

-- CreateIndex
CREATE UNIQUE INDEX "fx_revaluation_lines_revaluation_id_account_id_currency_key" ON "fx_revaluation_lines"("revaluation_id", "account_id", "currency");

-- AddForeignKey
ALTER TABLE "fx_revaluation_lines" ADD CONSTRAINT "fx_revaluation_lines_revaluation_id_fkey" FOREIGN KEY ("revaluation_id") REFERENCES "fx_revaluations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written controls (not expressible in Prisma).

-- One approved and at most one pending rate per company, currency and date.
CREATE UNIQUE INDEX fx_rates_one_approved ON fx_rates (company_id, currency, rate_date) WHERE status = 'APPROVED';
CREATE UNIQUE INDEX fx_rates_one_draft ON fx_rates (company_id, currency, rate_date) WHERE status = 'DRAFT';
ALTER TABLE fx_rates
  ADD CONSTRAINT fx_rates_positive CHECK (rate > 0),
  ADD CONSTRAINT fx_rates_currency_upper CHECK (currency = upper(currency));

-- One live revaluation (draft or posted) per company and date.
CREATE UNIQUE INDEX fx_revaluations_one_live ON fx_revaluations (company_id, as_of_date) WHERE status IN ('DRAFT', 'POSTED');
ALTER TABLE fx_revaluations ADD CONSTRAINT fx_revaluations_reversal_after CHECK (reversal_date > as_of_date);

ALTER TABLE ar_invoices ADD CONSTRAINT ar_invoices_fx_positive CHECK (fx_rate > 0);
ALTER TABLE ar_items ADD CONSTRAINT ar_items_fx_positive CHECK (fx_rate > 0);
ALTER TABLE ap_invoices ADD CONSTRAINT ap_invoices_fx_positive CHECK (fx_rate > 0);
ALTER TABLE ar_remittances ADD CONSTRAINT ar_remittances_fx_positive CHECK (fx_rate > 0);
ALTER TABLE cb_transfers ADD CONSTRAINT cb_transfers_to_amount_positive CHECK (to_amount IS NULL OR to_amount > 0);

-- Exchange-difference lines: a line may carry no transaction-currency amount and a one-sided base amount
-- (realised and unrealised exchange differences). Every other line stays single-sided in its own currency.
ALTER TABLE journal_lines DROP CONSTRAINT journal_lines_single_sided;
ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_single_sided CHECK (
  ((debit = 0) <> (credit = 0))
  OR (debit = 0 AND credit = 0 AND (base_debit = 0) <> (base_credit = 0))
);
