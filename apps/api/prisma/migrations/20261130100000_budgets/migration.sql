-- CreateEnum
CREATE TYPE "BudgetStatus" AS ENUM ('DRAFT', 'APPROVED', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BudgetRevisionKind" AS ENUM ('SUPPLEMENTARY', 'VIREMENT', 'REDUCTION');

-- CreateEnum
CREATE TYPE "BudgetRevisionStatus" AS ENUM ('DRAFT', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "CommitmentSource" AS ENUM ('REQUISITION', 'PO_LINE');

-- CreateEnum
CREATE TYPE "CommitmentStatus" AS ENUM ('OPEN', 'CLOSED', 'CONVERTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CommitmentEntryKind" AS ENUM ('COMMIT', 'AMEND', 'RELIEVE', 'RELEASE', 'CONVERT');

-- CreateEnum
CREATE TYPE "BgAllocationMethod" AS ENUM ('PERCENTAGE', 'FIXED', 'PRIORITY', 'MANUAL', 'CLAWBACK');

-- CreateEnum
CREATE TYPE "BgRunStatus" AS ENUM ('DRAFT', 'APPROVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BgSourceKind" AS ENUM ('RECEIPT', 'CLAWBACK');

-- AlterTable
ALTER TABLE "purchase_orders" ADD COLUMN     "requisition_ref" TEXT;

-- CreateTable
CREATE TABLE "bg_vote_heads" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "facility_id" UUID,
    "department_id" UUID,
    "parent_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_vote_heads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_vote_head_accounts" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "vote_head_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "facility_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_vote_head_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_budgets" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "fiscal_year" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "status" "BudgetStatus" NOT NULL DEFAULT 'DRAFT',
    "notes" TEXT,
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_budgets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_budget_lines" (
    "id" UUID NOT NULL,
    "budget_id" UUID NOT NULL,
    "vote_head_id" UUID NOT NULL,
    "original" DECIMAL(20,4) NOT NULL,
    "revised" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "notes" TEXT,

    CONSTRAINT "bg_budget_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_revisions" (
    "id" UUID NOT NULL,
    "budget_id" UUID NOT NULL,
    "rev_no" TEXT NOT NULL,
    "kind" "BudgetRevisionKind" NOT NULL,
    "reason" TEXT NOT NULL,
    "effective_date" DATE NOT NULL,
    "status" "BudgetRevisionStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_revision_lines" (
    "id" UUID NOT NULL,
    "revision_id" UUID NOT NULL,
    "vote_head_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "bg_revision_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_commitments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "vote_head_id" UUID,
    "source" "CommitmentSource" NOT NULL,
    "source_ref" TEXT NOT NULL,
    "document_no" TEXT NOT NULL,
    "requisition_ref" TEXT,
    "po_id" UUID,
    "po_line_id" UUID,
    "account_id" UUID,
    "expense_key" TEXT,
    "description" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "commit_date" DATE NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "relieved" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "released" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "received_not_invoiced" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "manual_release" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "status" "CommitmentStatus" NOT NULL DEFAULT 'OPEN',
    "exception" TEXT,
    "exception_ack_by" UUID,
    "exception_ack_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "bg_commitments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_commitment_entries" (
    "id" UUID NOT NULL,
    "commitment_id" UUID NOT NULL,
    "kind" "CommitmentEntryKind" NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "reason" TEXT,
    "trigger" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    "entry_date" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_commitment_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_allocation_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "vote_head_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "method" "BgAllocationMethod" NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "pct" DECIMAL(7,6),
    "cap_amount" DECIMAL(20,4),
    "payer_id" UUID,
    "service_line" TEXT,
    "facility_id" UUID,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_allocation_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_allocation_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "cutoff" TIMESTAMPTZ(6) NOT NULL,
    "status" "BgRunStatus" NOT NULL DEFAULT 'DRAFT',
    "total_source" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "allocated" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "unallocated" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bg_allocation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_allocation_sources" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "ar_allocation_id" UUID NOT NULL,
    "kind" "BgSourceKind" NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "facility_id" UUID NOT NULL,
    "payer_id" UUID,
    "service_line" TEXT NOT NULL,
    "received_date" DATE NOT NULL,

    CONSTRAINT "bg_allocation_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bg_allocation_lines" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "vote_head_id" UUID NOT NULL,
    "rule_id" UUID,
    "method" "BgAllocationMethod" NOT NULL,
    "facility_id" UUID,
    "payer_id" UUID,
    "service_line" TEXT,
    "amount" DECIMAL(20,4) NOT NULL,
    "note" TEXT,
    "created_by" UUID,

    CONSTRAINT "bg_allocation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bg_vote_heads_company_id_code_key" ON "bg_vote_heads"("company_id", "code");

-- CreateIndex
CREATE INDEX "bg_vote_head_accounts_company_id_account_id_idx" ON "bg_vote_head_accounts"("company_id", "account_id");

-- CreateIndex
CREATE INDEX "bg_budgets_company_id_fiscal_year_idx" ON "bg_budgets"("company_id", "fiscal_year");

-- CreateIndex
CREATE UNIQUE INDEX "bg_budget_lines_budget_id_vote_head_id_key" ON "bg_budget_lines"("budget_id", "vote_head_id");

-- CreateIndex
CREATE UNIQUE INDEX "bg_revisions_budget_id_rev_no_key" ON "bg_revisions"("budget_id", "rev_no");

-- CreateIndex
CREATE UNIQUE INDEX "bg_revision_lines_revision_id_vote_head_id_key" ON "bg_revision_lines"("revision_id", "vote_head_id");

-- CreateIndex
CREATE UNIQUE INDEX "bg_commitments_po_line_id_key" ON "bg_commitments"("po_line_id");

-- CreateIndex
CREATE INDEX "bg_commitments_company_id_vote_head_id_status_idx" ON "bg_commitments"("company_id", "vote_head_id", "status");

-- CreateIndex
CREATE INDEX "bg_commitments_company_id_requisition_ref_idx" ON "bg_commitments"("company_id", "requisition_ref");

-- CreateIndex
CREATE INDEX "bg_commitments_po_id_idx" ON "bg_commitments"("po_id");

-- CreateIndex
CREATE UNIQUE INDEX "bg_commitments_company_id_source_source_ref_key" ON "bg_commitments"("company_id", "source", "source_ref");

-- CreateIndex
CREATE INDEX "bg_commitment_entries_commitment_id_idx" ON "bg_commitment_entries"("commitment_id");

-- CreateIndex
CREATE INDEX "bg_allocation_rules_company_id_active_idx" ON "bg_allocation_rules"("company_id", "active");

-- CreateIndex
CREATE UNIQUE INDEX "bg_allocation_runs_company_id_run_no_key" ON "bg_allocation_runs"("company_id", "run_no");

-- CreateIndex
CREATE INDEX "bg_allocation_sources_run_id_idx" ON "bg_allocation_sources"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "bg_allocation_sources_ar_allocation_id_kind_key" ON "bg_allocation_sources"("ar_allocation_id", "kind");

-- CreateIndex
CREATE INDEX "bg_allocation_lines_run_id_idx" ON "bg_allocation_lines"("run_id");

-- CreateIndex
CREATE INDEX "bg_allocation_lines_vote_head_id_idx" ON "bg_allocation_lines"("vote_head_id");

-- AddForeignKey
ALTER TABLE "bg_vote_heads" ADD CONSTRAINT "bg_vote_heads_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "bg_vote_heads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_vote_head_accounts" ADD CONSTRAINT "bg_vote_head_accounts_vote_head_id_fkey" FOREIGN KEY ("vote_head_id") REFERENCES "bg_vote_heads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_budget_lines" ADD CONSTRAINT "bg_budget_lines_budget_id_fkey" FOREIGN KEY ("budget_id") REFERENCES "bg_budgets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_budget_lines" ADD CONSTRAINT "bg_budget_lines_vote_head_id_fkey" FOREIGN KEY ("vote_head_id") REFERENCES "bg_vote_heads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_revisions" ADD CONSTRAINT "bg_revisions_budget_id_fkey" FOREIGN KEY ("budget_id") REFERENCES "bg_budgets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_revision_lines" ADD CONSTRAINT "bg_revision_lines_revision_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "bg_revisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_commitments" ADD CONSTRAINT "bg_commitments_vote_head_id_fkey" FOREIGN KEY ("vote_head_id") REFERENCES "bg_vote_heads"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_commitment_entries" ADD CONSTRAINT "bg_commitment_entries_commitment_id_fkey" FOREIGN KEY ("commitment_id") REFERENCES "bg_commitments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_allocation_rules" ADD CONSTRAINT "bg_allocation_rules_vote_head_id_fkey" FOREIGN KEY ("vote_head_id") REFERENCES "bg_vote_heads"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_allocation_sources" ADD CONSTRAINT "bg_allocation_sources_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "bg_allocation_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bg_allocation_lines" ADD CONSTRAINT "bg_allocation_lines_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "bg_allocation_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── Integrity rules (Increment 6) ─────────────
-- One live (draft or approved) budget per company and fiscal year.
CREATE UNIQUE INDEX "bg_budgets_one_live_per_year" ON "bg_budgets" ("company_id", "fiscal_year") WHERE status IN ('DRAFT', 'APPROVED');
ALTER TABLE "bg_budgets" ADD CONSTRAINT "bg_budgets_dates_chk" CHECK (end_date >= start_date);
ALTER TABLE "bg_budget_lines" ADD CONSTRAINT "bg_budget_lines_amount_chk" CHECK (original >= 0 AND original + revised >= 0);
ALTER TABLE "bg_revision_lines" ADD CONSTRAINT "bg_revision_lines_amount_chk" CHECK (amount <> 0);
-- An account maps to one vote head per facility (NULL facility = company-wide default).
CREATE UNIQUE INDEX "bg_vote_head_accounts_unique" ON "bg_vote_head_accounts" ("company_id", "account_id", "facility_id") NULLS NOT DISTINCT;
ALTER TABLE "bg_commitments" ADD CONSTRAINT "bg_commitments_amounts_chk" CHECK (
  amount >= 0 AND relieved >= 0 AND released >= 0 AND relieved + released <= amount
  AND received_not_invoiced >= 0 AND manual_release >= 0);
ALTER TABLE "bg_allocation_rules" ADD CONSTRAINT "bg_allocation_rules_chk" CHECK (
  method IN ('PERCENTAGE', 'FIXED', 'PRIORITY')
  AND (pct IS NULL OR (pct > 0 AND pct <= 1))
  AND (cap_amount IS NULL OR cap_amount > 0)
  AND (method <> 'PERCENTAGE' OR pct IS NOT NULL)
  AND (method <> 'FIXED' OR cap_amount IS NOT NULL)
  AND (effective_to IS NULL OR effective_to >= effective_from));
-- One allocation run in preparation per company, so a receipt can never be earmarked twice.
CREATE UNIQUE INDEX "bg_allocation_runs_one_draft" ON "bg_allocation_runs" ("company_id") WHERE status = 'DRAFT';
ALTER TABLE "bg_allocation_runs" ADD CONSTRAINT "bg_allocation_runs_totals_chk" CHECK (allocated + unallocated = total_source);
ALTER TABLE "bg_allocation_sources" ADD CONSTRAINT "bg_allocation_sources_sign_chk" CHECK ((kind = 'RECEIPT' AND amount > 0) OR (kind = 'CLAWBACK' AND amount < 0));
