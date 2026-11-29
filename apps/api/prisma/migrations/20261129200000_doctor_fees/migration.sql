-- CreateEnum
CREATE TYPE "DoctorFeeModel" AS ENUM ('RETENTION_ADVANCE', 'FULL_COLLECTED', 'REVENUE_SHARE', 'GUARANTEED_MINIMUM', 'HYBRID_ADVANCE');

-- CreateEnum
CREATE TYPE "DoctorContractStatus" AS ENUM ('DRAFT', 'APPROVED', 'TERMINATED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "GuaranteeUnit" AS ENUM ('SESSION', 'PROCEDURE');

-- CreateEnum
CREATE TYPE "DoctorFeeLineStatus" AS ENUM ('OPEN', 'CLOSED', 'REVERSED', 'UNCONTRACTED');

-- CreateEnum
CREATE TYPE "DoctorAdvanceKind" AS ENUM ('ADVANCE', 'GUARANTEE');

-- CreateEnum
CREATE TYPE "DoctorAdvanceStatus" AS ENUM ('DRAFT', 'APPROVED', 'PAID', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DoctorMovementKind" AS ENUM ('ACCRUAL', 'RECOVERY', 'TOP_UP', 'DISBURSEMENT');

-- CreateEnum
CREATE TYPE "DoctorRunStatus" AS ENUM ('DRAFT', 'APPROVED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DoctorPayStatus" AS ENUM ('PENDING', 'PAID', 'FAILED');

-- CreateTable
CREATE TABLE "dr_doctors" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "specialty" TEXT,
    "withholding_rate" DECIMAL(7,6) NOT NULL DEFAULT 0.05,
    "advance_limit" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "payee_method" "PaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER',
    "payee_cipher" TEXT,
    "payee_last4" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dr_doctors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_contracts" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "model" "DoctorFeeModel" NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "share_pct" DECIMAL(7,6) NOT NULL,
    "retention_pct" DECIMAL(7,6),
    "advance_pct" DECIMAL(7,6) NOT NULL DEFAULT 0,
    "guarantee_unit" "GuaranteeUnit",
    "guarantee_rate" DECIMAL(20,4),
    "status" "DoctorContractStatus" NOT NULL DEFAULT 'DRAFT',
    "notes" TEXT,
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dr_contracts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_contract_rates" (
    "id" UUID NOT NULL,
    "contract_id" UUID NOT NULL,
    "service_line" TEXT NOT NULL,
    "share_pct" DECIMAL(7,6) NOT NULL,

    CONSTRAINT "dr_contract_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_fee_lines" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "doctor_id" UUID,
    "doctor_ref" TEXT NOT NULL,
    "contract_id" UUID,
    "ar_line_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "service_line" TEXT NOT NULL,
    "invoice_date" DATE NOT NULL,
    "share_pct" DECIMAL(7,6) NOT NULL DEFAULT 0,
    "advance_pct" DECIMAL(7,6) NOT NULL DEFAULT 0,
    "gross" DECIMAL(20,4) NOT NULL,
    "billed" DECIMAL(20,4) NOT NULL,
    "collected" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "written_off" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "accrued" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "advance_allocated" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "recovered" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "recovery_base" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "status" "DoctorFeeLineStatus" NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "dr_fee_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_advances" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "kind" "DoctorAdvanceKind" NOT NULL,
    "period_code" TEXT,
    "amount" DECIMAL(20,4) NOT NULL,
    "withholding" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "base_accrued" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "recovered" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "released" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "status" "DoctorAdvanceStatus" NOT NULL DEFAULT 'DRAFT',
    "reference" TEXT,
    "reason" TEXT,
    "run_id" UUID,
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "paid_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dr_advances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_advance_allocations" (
    "id" UUID NOT NULL,
    "advance_id" UUID NOT NULL,
    "fee_line_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "released_at" TIMESTAMPTZ(6),

    CONSTRAINT "dr_advance_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_fund_movements" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "fee_line_id" UUID,
    "kind" "DoctorMovementKind" NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "sync_id" UUID,
    "source_id" UUID,
    "journal_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dr_fund_movements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_fee_syncs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "lines_created" INTEGER NOT NULL,
    "lines_changed" INTEGER NOT NULL,
    "accrued" DECIMAL(20,4) NOT NULL,
    "recovered" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dr_fee_syncs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_settlement_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "period_code" TEXT NOT NULL,
    "pay_date" DATE NOT NULL,
    "status" "DoctorRunStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dr_settlement_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dr_settlement_lines" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "doctor_id" UUID NOT NULL,
    "balance" DECIMAL(20,4) NOT NULL,
    "top_up" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "top_up_recoverable" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "guarantee_units" INTEGER NOT NULL DEFAULT 0,
    "gross" DECIMAL(20,4) NOT NULL,
    "withholding" DECIMAL(20,4) NOT NULL,
    "net" DECIMAL(20,4) NOT NULL,
    "status" "DoctorPayStatus" NOT NULL DEFAULT 'PENDING',
    "reference" TEXT,
    "failure_reason" TEXT,
    "journal_id" UUID,

    CONSTRAINT "dr_settlement_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dr_doctors_company_id_code_key" ON "dr_doctors"("company_id", "code");

-- CreateIndex
CREATE INDEX "dr_contracts_doctor_id_status_effective_from_idx" ON "dr_contracts"("doctor_id", "status", "effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "dr_contract_rates_contract_id_service_line_key" ON "dr_contract_rates"("contract_id", "service_line");

-- CreateIndex
CREATE UNIQUE INDEX "dr_fee_lines_ar_line_id_key" ON "dr_fee_lines"("ar_line_id");

-- CreateIndex
CREATE INDEX "dr_fee_lines_company_id_doctor_id_status_idx" ON "dr_fee_lines"("company_id", "doctor_id", "status");

-- CreateIndex
CREATE INDEX "dr_fee_lines_company_id_status_idx" ON "dr_fee_lines"("company_id", "status");

-- CreateIndex
CREATE INDEX "dr_advances_company_id_doctor_id_status_idx" ON "dr_advances"("company_id", "doctor_id", "status");

-- CreateIndex
CREATE INDEX "dr_advance_allocations_fee_line_id_idx" ON "dr_advance_allocations"("fee_line_id");

-- CreateIndex
CREATE INDEX "dr_advance_allocations_advance_id_idx" ON "dr_advance_allocations"("advance_id");

-- CreateIndex
CREATE INDEX "dr_fund_movements_company_id_doctor_id_created_at_idx" ON "dr_fund_movements"("company_id", "doctor_id", "created_at");

-- CreateIndex
CREATE INDEX "dr_fee_syncs_company_id_created_at_idx" ON "dr_fee_syncs"("company_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "dr_settlement_runs_company_id_run_no_key" ON "dr_settlement_runs"("company_id", "run_no");

-- CreateIndex
CREATE UNIQUE INDEX "dr_settlement_lines_run_id_doctor_id_key" ON "dr_settlement_lines"("run_id", "doctor_id");

-- AddForeignKey
ALTER TABLE "dr_contracts" ADD CONSTRAINT "dr_contracts_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "dr_doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_contract_rates" ADD CONSTRAINT "dr_contract_rates_contract_id_fkey" FOREIGN KEY ("contract_id") REFERENCES "dr_contracts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_fee_lines" ADD CONSTRAINT "dr_fee_lines_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "dr_doctors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_advances" ADD CONSTRAINT "dr_advances_doctor_id_fkey" FOREIGN KEY ("doctor_id") REFERENCES "dr_doctors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_advance_allocations" ADD CONSTRAINT "dr_advance_allocations_advance_id_fkey" FOREIGN KEY ("advance_id") REFERENCES "dr_advances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_advance_allocations" ADD CONSTRAINT "dr_advance_allocations_fee_line_id_fkey" FOREIGN KEY ("fee_line_id") REFERENCES "dr_fee_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_fund_movements" ADD CONSTRAINT "dr_fund_movements_fee_line_id_fkey" FOREIGN KEY ("fee_line_id") REFERENCES "dr_fee_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dr_settlement_lines" ADD CONSTRAINT "dr_settlement_lines_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "dr_settlement_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── Integrity rules (Increment 5) ─────────────
ALTER TABLE "dr_doctors" ADD CONSTRAINT "dr_doctors_rates_chk" CHECK (withholding_rate >= 0 AND withholding_rate < 1 AND advance_limit >= 0);
ALTER TABLE "dr_contracts" ADD CONSTRAINT "dr_contracts_pct_chk" CHECK (
  share_pct >= 0 AND share_pct <= 1 AND advance_pct >= 0 AND advance_pct <= 1
  AND (retention_pct IS NULL OR (retention_pct >= 0 AND retention_pct <= 1))
  AND (guarantee_rate IS NULL OR guarantee_rate > 0)
  AND (effective_to IS NULL OR effective_to >= effective_from));
ALTER TABLE "dr_contract_rates" ADD CONSTRAINT "dr_contract_rates_pct_chk" CHECK (share_pct >= 0 AND share_pct <= 1);
-- Advance recovered from a line never exceeds what was allocated to it.
ALTER TABLE "dr_fee_lines" ADD CONSTRAINT "dr_fee_lines_amounts_chk" CHECK (
  collected >= 0 AND written_off >= 0 AND accrued >= 0 AND advance_allocated >= 0 AND recovered >= 0 AND recovered <= advance_allocated);
ALTER TABLE "dr_advances" ADD CONSTRAINT "dr_advances_amount_chk" CHECK (
  amount > 0 AND withholding >= 0 AND withholding <= amount AND recovered >= 0 AND released >= 0 AND recovered + released <= amount);
ALTER TABLE "dr_advance_allocations" ADD CONSTRAINT "dr_advance_allocations_amount_chk" CHECK (amount > 0);
ALTER TABLE "dr_settlement_lines" ADD CONSTRAINT "dr_settlement_lines_amounts_chk" CHECK (
  top_up >= 0 AND top_up_recoverable >= 0 AND top_up_recoverable <= top_up AND gross > 0 AND withholding >= 0 AND net = gross - withholding);
-- One settlement run in preparation per company, so a fund balance can never be put into two runs.
CREATE UNIQUE INDEX "dr_settlement_runs_one_active" ON "dr_settlement_runs" ("company_id") WHERE status IN ('DRAFT', 'APPROVED');
-- One guarantee top-up per doctor and period.
CREATE UNIQUE INDEX "dr_advances_one_guarantee_per_period" ON "dr_advances" ("doctor_id", "period_code") WHERE kind = 'GUARANTEE' AND status <> 'CANCELLED';
