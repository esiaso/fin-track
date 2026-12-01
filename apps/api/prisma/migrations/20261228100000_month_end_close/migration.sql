-- Increment 18: month-end close. Close checklist sign-offs, received-not-invoiced accrual runs.
CREATE TYPE "AccrualRunStatus" AS ENUM ('DRAFT', 'POSTED', 'REJECTED', 'CANCELLED');

CREATE TABLE "period_close_signoffs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "item_code" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "signed_by" UUID NOT NULL,
    "signed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_by" UUID,
    "revoked_at" TIMESTAMPTZ(6),
    CONSTRAINT "period_close_signoffs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "period_close_signoffs_period_fkey" FOREIGN KEY ("period_id") REFERENCES "fiscal_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "period_close_signoffs_reason_present" CHECK (length(btrim("reason")) > 0)
);
CREATE INDEX "period_close_signoffs_period_id_item_code_idx" ON "period_close_signoffs"("period_id", "item_code");
-- At most one live sign-off per item and period.
CREATE UNIQUE INDEX "period_close_signoffs_one_live" ON "period_close_signoffs"("period_id", "item_code") WHERE "revoked_at" IS NULL;

CREATE TABLE "accrual_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "as_of_date" DATE NOT NULL,
    "reversal_date" DATE NOT NULL,
    "status" "AccrualRunStatus" NOT NULL DEFAULT 'DRAFT',
    "total_base" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID,
    "reversal_journal_id" UUID,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,
    CONSTRAINT "accrual_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "accrual_runs_period_fkey" FOREIGN KEY ("period_id") REFERENCES "fiscal_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "accrual_runs_journal_fkey" FOREIGN KEY ("journal_id") REFERENCES "journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "accrual_runs_reversal_journal_fkey" FOREIGN KEY ("reversal_journal_id") REFERENCES "journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "accrual_runs_reversal_after" CHECK ("reversal_date" > "as_of_date"),
    CONSTRAINT "accrual_runs_total_nonneg" CHECK ("total_base" >= 0),
    CONSTRAINT "accrual_runs_posted_has_journals" CHECK ("status" <> 'POSTED' OR ("journal_id" IS NOT NULL AND "reversal_journal_id" IS NOT NULL) OR "total_base" = 0),
    CONSTRAINT "accrual_runs_checker" CHECK ("decided_by" IS NULL OR "status" = 'CANCELLED' OR "decided_by" <> "created_by")
);
CREATE UNIQUE INDEX "accrual_runs_company_id_run_no_key" ON "accrual_runs"("company_id", "run_no");
CREATE UNIQUE INDEX "accrual_runs_journal_id_key" ON "accrual_runs"("journal_id");
CREATE UNIQUE INDEX "accrual_runs_reversal_journal_id_key" ON "accrual_runs"("reversal_journal_id");
CREATE INDEX "accrual_runs_company_id_period_id_idx" ON "accrual_runs"("company_id", "period_id");
-- One live (waiting or posted) accrual run per period.
CREATE UNIQUE INDEX "accrual_runs_one_live" ON "accrual_runs"("period_id") WHERE "status" IN ('DRAFT', 'POSTED');

CREATE TABLE "accrual_lines" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "po_id" UUID NOT NULL,
    "po_line_id" UUID NOT NULL,
    "po_number" TEXT NOT NULL,
    "line_ref" TEXT NOT NULL,
    "supplier_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "expense_key" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "qty_received" DECIMAL(20,4) NOT NULL,
    "qty_invoiced" DECIMAL(20,4) NOT NULL,
    "qty_accrued" DECIMAL(20,4) NOT NULL,
    "unit_price" DECIMAL(20,4) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "fx_rate" DECIMAL(20,10) NOT NULL,
    "base_amount" DECIMAL(20,4) NOT NULL,
    CONSTRAINT "accrual_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "accrual_lines_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "accrual_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "accrual_lines_qty" CHECK ("qty_accrued" > 0 AND "qty_accrued" = "qty_received" - "qty_invoiced"),
    CONSTRAINT "accrual_lines_amount_nonneg" CHECK ("amount" >= 0 AND "base_amount" >= 0 AND "fx_rate" > 0)
);
CREATE UNIQUE INDEX "accrual_lines_run_id_po_line_id_key" ON "accrual_lines"("run_id", "po_line_id");

-- Liability for goods and services received but not yet invoiced: account 2310 and mapping AP_ACCRUALS for existing companies.
INSERT INTO accounts (id, company_id, code, name, type, normal_balance, control_type)
SELECT gen_random_uuid(), c.id, '2310', 'Goods and Services Received Not Invoiced', 'LIABILITY', 'CREDIT', 'NONE'
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '2310')
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = c.id AND m.mapping_key = 'AP_ACCRUALS');
INSERT INTO account_mappings (id, company_id, mapping_key, account_id)
SELECT gen_random_uuid(), a.company_id, 'AP_ACCRUALS', a.id
  FROM accounts a
 WHERE a.code = '2310' AND a.name = 'Goods and Services Received Not Invoiced'
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = a.company_id AND m.mapping_key = 'AP_ACCRUALS');
