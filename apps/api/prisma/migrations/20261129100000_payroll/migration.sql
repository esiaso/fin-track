-- CreateEnum
CREATE TYPE "PayrollBatchType" AS ENUM ('REGULAR', 'SUPPLEMENTARY', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "PayrollBatchStatus" AS ENUM ('VALIDATED', 'APPROVED', 'POSTED', 'PARTIALLY_SETTLED', 'SETTLED', 'SUPERSEDED', 'REVERSED');

-- CreateEnum
CREATE TYPE "PayrollComponentKind" AS ENUM ('EARNING', 'REIMBURSEMENT', 'ADVANCE', 'EMPLOYER_CONTRIBUTION', 'DEDUCTION', 'RECOVERY');

-- CreateEnum
CREATE TYPE "PayrollCreditorKind" AS ENUM ('STATUTORY', 'THIRD_PARTY');

-- CreateEnum
CREATE TYPE "PayrollLineStatus" AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID', 'NOT_PAYABLE', 'REVERSED');

-- CreateEnum
CREATE TYPE "PayrollPeriodStatus" AS ENUM ('OPEN', 'LOCKED');

-- CreateEnum
CREATE TYPE "PayRunStatus" AS ENUM ('DRAFT', 'APPROVED', 'EXECUTING', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PayRunItemStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PayrollRemittanceStatus" AS ENUM ('DRAFT', 'APPROVED', 'PAID', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LiabilityAllocationKind" AS ENUM ('PAYMENT', 'ADJUSTMENT');

-- AlterEnum
ALTER TYPE "ControlAccountType" ADD VALUE 'STAFF_RECEIVABLE';

-- CreateTable
CREATE TABLE "pr_settings" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "allow_partial_net_pay" BOOLEAN NOT NULL DEFAULT false,
    "statutory_due_day" INTEGER NOT NULL DEFAULT 9,

    CONSTRAINT "pr_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_creditors" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "PayrollCreditorKind" NOT NULL,
    "mapping_key" TEXT NOT NULL,
    "due_day" INTEGER,
    "payee_ref" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_creditors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_periods" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_code" TEXT NOT NULL,
    "status" "PayrollPeriodStatus" NOT NULL DEFAULT 'OPEN',
    "locked_by" UUID,
    "locked_at" TIMESTAMPTZ(6),

    CONSTRAINT "pr_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_payees" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "employee_ref" TEXT NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "account_cipher" TEXT NOT NULL,
    "account_last4" TEXT NOT NULL,
    "bank_code" TEXT,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "pr_payees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_batches" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "batch_ref" TEXT NOT NULL,
    "source_entity_id" TEXT NOT NULL,
    "source_version" INTEGER NOT NULL,
    "source_event_id" UUID NOT NULL,
    "batch_type" "PayrollBatchType" NOT NULL,
    "adjusts_batch_ref" TEXT,
    "period_code" TEXT NOT NULL,
    "pay_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "employee_count" INTEGER NOT NULL,
    "gross_total" DECIMAL(20,4) NOT NULL,
    "deductions_total" DECIMAL(20,4) NOT NULL,
    "employer_total" DECIMAL(20,4) NOT NULL,
    "net_total" DECIMAL(20,4) NOT NULL,
    "content_hash" TEXT NOT NULL,
    "approved_upstream_by" TEXT,
    "status" "PayrollBatchStatus" NOT NULL DEFAULT 'VALIDATED',
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "journal_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_batch_components" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "PayrollComponentKind" NOT NULL,
    "department_id" UUID,
    "mapping_key" TEXT,
    "creditor_id" UUID,
    "amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "pr_batch_components_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_lines" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "employee_ref" TEXT NOT NULL,
    "department_id" UUID,
    "method" "PaymentMethod" NOT NULL,
    "net_pay" DECIMAL(20,4) NOT NULL,
    "paid_amount" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "status" "PayrollLineStatus" NOT NULL DEFAULT 'UNPAID',
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "pr_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_liabilities" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "creditor_id" UUID NOT NULL,
    "period_code" TEXT NOT NULL,
    "employee_amount" DECIMAL(20,4) NOT NULL,
    "employer_amount" DECIMAL(20,4) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "settled" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "due_date" DATE NOT NULL,
    "reversed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_liabilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_pay_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "pay_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "bank_mapping_key" TEXT NOT NULL,
    "status" "PayRunStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "released_by" UUID,
    "released_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_pay_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_pay_run_items" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "status" "PayRunItemStatus" NOT NULL DEFAULT 'PENDING',
    "reference" TEXT,
    "failure_reason" TEXT,
    "journal_id" UUID,
    "return_journal_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "pr_pay_run_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_pay_run_results" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "file_ref" TEXT NOT NULL,
    "paid" INTEGER NOT NULL,
    "failed" INTEGER NOT NULL,
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_pay_run_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_remittances" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "creditor_id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "pay_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "method" "PaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER',
    "bank_mapping_key" TEXT NOT NULL DEFAULT 'BANK:DEFAULT',
    "status" "PayrollRemittanceStatus" NOT NULL DEFAULT 'DRAFT',
    "bank_reference" TEXT,
    "failure_reason" TEXT,
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pr_remittances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pr_liability_allocations" (
    "id" UUID NOT NULL,
    "liability_id" UUID NOT NULL,
    "kind" "LiabilityAllocationKind" NOT NULL,
    "remittance_id" UUID,
    "source_liability_id" UUID,
    "amount" DECIMAL(20,4) NOT NULL,
    "applied" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMPTZ(6),

    CONSTRAINT "pr_liability_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "pr_settings_company_id_key" ON "pr_settings"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_creditors_company_id_code_key" ON "pr_creditors"("company_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "pr_periods_company_id_period_code_key" ON "pr_periods"("company_id", "period_code");

-- CreateIndex
CREATE UNIQUE INDEX "pr_payees_company_id_employee_ref_key" ON "pr_payees"("company_id", "employee_ref");

-- CreateIndex
CREATE INDEX "pr_batches_company_id_period_code_status_idx" ON "pr_batches"("company_id", "period_code", "status");

-- CreateIndex
CREATE UNIQUE INDEX "pr_batches_company_id_source_entity_id_source_version_key" ON "pr_batches"("company_id", "source_entity_id", "source_version");

-- CreateIndex
CREATE INDEX "pr_batch_components_batch_id_idx" ON "pr_batch_components"("batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_lines_batch_id_employee_ref_key" ON "pr_lines"("batch_id", "employee_ref");

-- CreateIndex
CREATE INDEX "pr_liabilities_company_id_creditor_id_idx" ON "pr_liabilities"("company_id", "creditor_id");

-- CreateIndex
CREATE UNIQUE INDEX "pr_pay_runs_company_id_run_no_key" ON "pr_pay_runs"("company_id", "run_no");

-- CreateIndex
CREATE INDEX "pr_pay_run_items_line_id_status_idx" ON "pr_pay_run_items"("line_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "pr_pay_run_results_run_id_file_ref_key" ON "pr_pay_run_results"("run_id", "file_ref");

-- CreateIndex
CREATE UNIQUE INDEX "pr_remittances_company_id_creditor_id_reference_key" ON "pr_remittances"("company_id", "creditor_id", "reference");

-- CreateIndex
CREATE INDEX "pr_liability_allocations_liability_id_idx" ON "pr_liability_allocations"("liability_id");

-- AddForeignKey
ALTER TABLE "pr_batch_components" ADD CONSTRAINT "pr_batch_components_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "pr_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_lines" ADD CONSTRAINT "pr_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "pr_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_liabilities" ADD CONSTRAINT "pr_liabilities_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "pr_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_liabilities" ADD CONSTRAINT "pr_liabilities_creditor_id_fkey" FOREIGN KEY ("creditor_id") REFERENCES "pr_creditors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_pay_run_items" ADD CONSTRAINT "pr_pay_run_items_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "pr_pay_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_pay_run_items" ADD CONSTRAINT "pr_pay_run_items_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "pr_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_pay_run_results" ADD CONSTRAINT "pr_pay_run_results_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "pr_pay_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_remittances" ADD CONSTRAINT "pr_remittances_creditor_id_fkey" FOREIGN KEY ("creditor_id") REFERENCES "pr_creditors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_liability_allocations" ADD CONSTRAINT "pr_liability_allocations_liability_id_fkey" FOREIGN KEY ("liability_id") REFERENCES "pr_liabilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_liability_allocations" ADD CONSTRAINT "pr_liability_allocations_remittance_id_fkey" FOREIGN KEY ("remittance_id") REFERENCES "pr_remittances"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ── Integrity constraints (defence in depth; services validate first) ──
ALTER TABLE "pr_lines" ADD CONSTRAINT "pr_lines_paid_chk" CHECK (paid_amount >= 0 AND (net_pay < 0 OR paid_amount <= net_pay));
ALTER TABLE "pr_pay_run_items" ADD CONSTRAINT "pr_pay_run_items_amount_chk" CHECK (amount > 0);
ALTER TABLE "pr_remittances" ADD CONSTRAINT "pr_remittances_amount_chk" CHECK (amount > 0);
ALTER TABLE "pr_liability_allocations" ADD CONSTRAINT "pr_liability_allocations_amount_chk" CHECK (amount > 0);
ALTER TABLE "pr_liabilities" ADD CONSTRAINT "pr_liabilities_settled_chk" CHECK (
  (amount >= 0 AND settled >= 0 AND settled <= amount) OR (amount < 0 AND settled <= 0 AND settled >= amount));
ALTER TABLE "pr_settings" ADD CONSTRAINT "pr_settings_due_day_chk" CHECK (statutory_due_day BETWEEN 1 AND 28);
ALTER TABLE "pr_creditors" ADD CONSTRAINT "pr_creditors_due_day_chk" CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 28);

-- Replay protection beyond the inbox: one live regular payroll per facility and period, and the same content
-- (by PeopleTrack content hash) can never be live twice in the same period under different batch ids.
-- (Identical content in different periods is normal: fixed salaries repeat month to month.)
CREATE UNIQUE INDEX "pr_batches_one_regular_per_period" ON "pr_batches" (company_id, facility_id, period_code)
  WHERE batch_type = 'REGULAR' AND status NOT IN ('SUPERSEDED', 'REVERSED');
CREATE UNIQUE INDEX "pr_batches_live_content" ON "pr_batches" (company_id, period_code, content_hash)
  WHERE status NOT IN ('SUPERSEDED', 'REVERSED');
