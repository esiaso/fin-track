-- Increment 19: fixed asset register, depreciation runs, disposals and transfers (A-FA-01..06).
-- CreateEnum
CREATE TYPE "DepreciationMethod" AS ENUM ('STRAIGHT_LINE', 'REDUCING_BALANCE');

-- CreateEnum
CREATE TYPE "AssetSource" AS ENUM ('AP_INVOICE', 'RECLASS', 'OPENING');

-- CreateEnum
CREATE TYPE "AssetStatus" AS ENUM ('DRAFT', 'ACTIVE', 'FULLY_DEPRECIATED', 'DISPOSED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AssetDocStatus" AS ENUM ('DRAFT', 'POSTED', 'REJECTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "asset_categories" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cost_account_id" UUID NOT NULL,
    "accum_account_id" UUID NOT NULL,
    "expense_account_id" UUID NOT NULL,
    "method" "DepreciationMethod" NOT NULL DEFAULT 'STRAIGHT_LINE',
    "useful_life_months" INTEGER NOT NULL,
    "annual_rate" DECIMAL(9,6),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "asset_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fixed_assets" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "asset_no" TEXT NOT NULL,
    "category_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "tag_no" TEXT,
    "serial_no" TEXT,
    "source" "AssetSource" NOT NULL,
    "source_account_id" UUID NOT NULL,
    "ap_invoice_id" UUID,
    "ap_invoice_line_no" INTEGER,
    "in_service_date" DATE NOT NULL,
    "posting_date" DATE NOT NULL,
    "cost" DECIMAL(20,4) NOT NULL,
    "residual_value" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "method" "DepreciationMethod" NOT NULL,
    "useful_life_months" INTEGER NOT NULL,
    "annual_rate" DECIMAL(9,6),
    "opening_accumulated" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "accumulated_depreciation" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "depreciated_to" DATE,
    "status" "AssetStatus" NOT NULL DEFAULT 'DRAFT',
    "journal_id" UUID,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,
    "disposed_on" DATE,

    CONSTRAINT "fixed_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "depreciation_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "as_of_date" DATE NOT NULL,
    "status" "AssetDocStatus" NOT NULL DEFAULT 'DRAFT',
    "total_base" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "depreciation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "depreciation_lines" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "asset_no" TEXT NOT NULL,
    "facility_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "expense_account_id" UUID NOT NULL,
    "accum_account_id" UUID NOT NULL,
    "from_date" DATE NOT NULL,
    "to_date" DATE NOT NULL,
    "accumulated_before" DECIMAL(20,4) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "depreciation_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_disposals" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "disposal_no" TEXT NOT NULL,
    "disposal_date" DATE NOT NULL,
    "proceeds" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "bank_mapping_key" TEXT,
    "reason" TEXT NOT NULL,
    "status" "AssetDocStatus" NOT NULL DEFAULT 'DRAFT',
    "cost_at_disposal" DECIMAL(20,4),
    "accumulated_at_disposal" DECIMAL(20,4),
    "gain_loss" DECIMAL(20,4),
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "asset_disposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "asset_transfers" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "from_facility_id" UUID NOT NULL,
    "to_facility_id" UUID NOT NULL,
    "transfer_date" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "cost" DECIMAL(20,4) NOT NULL,
    "accumulated" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "asset_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "asset_categories_company_id_code_key" ON "asset_categories"("company_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_assets_journal_id_key" ON "fixed_assets"("journal_id");

-- CreateIndex
CREATE INDEX "fixed_assets_company_id_status_idx" ON "fixed_assets"("company_id", "status");

-- CreateIndex
CREATE INDEX "fixed_assets_ap_invoice_id_ap_invoice_line_no_idx" ON "fixed_assets"("ap_invoice_id", "ap_invoice_line_no");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_assets_company_id_asset_no_key" ON "fixed_assets"("company_id", "asset_no");

-- CreateIndex
CREATE UNIQUE INDEX "depreciation_runs_journal_id_key" ON "depreciation_runs"("journal_id");

-- CreateIndex
CREATE INDEX "depreciation_runs_company_id_period_id_idx" ON "depreciation_runs"("company_id", "period_id");

-- CreateIndex
CREATE UNIQUE INDEX "depreciation_runs_company_id_run_no_key" ON "depreciation_runs"("company_id", "run_no");

-- CreateIndex
CREATE INDEX "depreciation_lines_asset_id_idx" ON "depreciation_lines"("asset_id");

-- CreateIndex
CREATE UNIQUE INDEX "depreciation_lines_run_id_asset_id_key" ON "depreciation_lines"("run_id", "asset_id");

-- CreateIndex
CREATE UNIQUE INDEX "asset_disposals_journal_id_key" ON "asset_disposals"("journal_id");

-- CreateIndex
CREATE INDEX "asset_disposals_asset_id_idx" ON "asset_disposals"("asset_id");

-- CreateIndex
CREATE UNIQUE INDEX "asset_disposals_company_id_disposal_no_key" ON "asset_disposals"("company_id", "disposal_no");

-- CreateIndex
CREATE UNIQUE INDEX "asset_transfers_journal_id_key" ON "asset_transfers"("journal_id");

-- CreateIndex
CREATE INDEX "asset_transfers_asset_id_idx" ON "asset_transfers"("asset_id");

-- AddForeignKey
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "depreciation_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Foreign keys
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_cost_account_fkey" FOREIGN KEY ("cost_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_accum_account_fkey" FOREIGN KEY ("accum_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_expense_account_fkey" FOREIGN KEY ("expense_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_category_fkey" FOREIGN KEY ("category_id") REFERENCES "asset_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_source_account_fkey" FOREIGN KEY ("source_account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_ap_invoice_fkey" FOREIGN KEY ("ap_invoice_id") REFERENCES "ap_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_journal_fkey" FOREIGN KEY ("journal_id") REFERENCES "journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_period_fkey" FOREIGN KEY ("period_id") REFERENCES "fiscal_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_journal_fkey" FOREIGN KEY ("journal_id") REFERENCES "journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_asset_fkey" FOREIGN KEY ("asset_id") REFERENCES "fixed_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_asset_fkey" FOREIGN KEY ("asset_id") REFERENCES "fixed_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_journal_fkey" FOREIGN KEY ("journal_id") REFERENCES "journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_transfers" ADD CONSTRAINT "asset_transfers_asset_fkey" FOREIGN KEY ("asset_id") REFERENCES "fixed_assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_transfers" ADD CONSTRAINT "asset_transfers_journal_fkey" FOREIGN KEY ("journal_id") REFERENCES "journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Integrity rules the services also enforce.
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_life" CHECK ("useful_life_months" BETWEEN 1 AND 1200);
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_rate" CHECK (("method" = 'REDUCING_BALANCE') = ("annual_rate" IS NOT NULL) AND ("annual_rate" IS NULL OR ("annual_rate" > 0 AND "annual_rate" < 1)));
ALTER TABLE "asset_categories" ADD CONSTRAINT "asset_categories_distinct_accounts" CHECK ("cost_account_id" <> "accum_account_id" AND "cost_account_id" <> "expense_account_id" AND "accum_account_id" <> "expense_account_id");
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_amounts" CHECK ("cost" > 0 AND "residual_value" >= 0 AND "residual_value" < "cost" AND "opening_accumulated" >= 0 AND "accumulated_depreciation" >= "opening_accumulated" AND "accumulated_depreciation" <= "cost" - "residual_value");
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_life" CHECK ("useful_life_months" BETWEEN 1 AND 1200);
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_rate" CHECK (("method" = 'REDUCING_BALANCE') = ("annual_rate" IS NOT NULL));
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_ap_source" CHECK (("source" = 'AP_INVOICE') = ("ap_invoice_id" IS NOT NULL AND "ap_invoice_line_no" IS NOT NULL));
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_opening_only" CHECK ("source" = 'OPENING' OR "opening_accumulated" = 0);
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_checker" CHECK ("decided_by" IS NULL OR "status" = 'CANCELLED' OR "decided_by" <> "created_by");
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_disposed" CHECK (("status" = 'DISPOSED') = ("disposed_on" IS NOT NULL));
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_total_pos" CHECK ("total_base" > 0);
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_posted_has_journal" CHECK ("status" <> 'POSTED' OR "journal_id" IS NOT NULL);
ALTER TABLE "depreciation_runs" ADD CONSTRAINT "depreciation_runs_checker" CHECK ("decided_by" IS NULL OR "status" = 'CANCELLED' OR "decided_by" <> "created_by");
ALTER TABLE "depreciation_lines" ADD CONSTRAINT "depreciation_lines_amount" CHECK ("amount" > 0 AND "accumulated_before" >= 0 AND "to_date" >= "from_date");
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_proceeds" CHECK ("proceeds" >= 0 AND ("proceeds" = 0 OR "bank_mapping_key" IS NOT NULL));
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_reason_present" CHECK (length(btrim("reason")) > 0);
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_posted_has_journal" CHECK ("status" <> 'POSTED' OR ("journal_id" IS NOT NULL AND "gain_loss" IS NOT NULL));
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_checker" CHECK ("decided_by" IS NULL OR "status" = 'CANCELLED' OR "decided_by" <> "created_by");
ALTER TABLE "asset_transfers" ADD CONSTRAINT "asset_transfers_facilities" CHECK ("from_facility_id" <> "to_facility_id");
ALTER TABLE "asset_transfers" ADD CONSTRAINT "asset_transfers_reason_present" CHECK (length(btrim("reason")) > 0);

-- One live (waiting or posted) depreciation run per period, and one live disposal per asset.
CREATE UNIQUE INDEX "depreciation_runs_one_live" ON "depreciation_runs"("period_id") WHERE "status" IN ('DRAFT', 'POSTED');
CREATE UNIQUE INDEX "asset_disposals_one_live" ON "asset_disposals"("asset_id") WHERE "status" IN ('DRAFT', 'POSTED');

-- Accounts and mappings for existing companies: accumulated depreciation (contra-asset), depreciation expense, gain or
-- loss on disposal, and opening balances for assets brought in from a previous system (retained earnings).
INSERT INTO accounts (id, company_id, code, name, type, normal_balance, control_type)
SELECT gen_random_uuid(), c.id, v.code, v.name, v.type::"AccountType", v.nb::"NormalBalance", 'NONE'
  FROM companies c
 CROSS JOIN (VALUES ('1610', 'Accumulated Depreciation - Medical Equipment', 'ASSET', 'CREDIT'),
                    ('6600', 'Depreciation', 'EXPENSE', 'DEBIT'),
                    ('4970', 'Gain or Loss on Disposal of Assets', 'REVENUE', 'CREDIT')) AS v(code, name, type, nb)
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code);
INSERT INTO account_mappings (id, company_id, mapping_key, account_id)
SELECT gen_random_uuid(), a.company_id, 'ASSET_DISPOSAL_GAIN_LOSS', a.id
  FROM accounts a
 WHERE a.code = '4970' AND a.name = 'Gain or Loss on Disposal of Assets'
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = a.company_id AND m.mapping_key = 'ASSET_DISPOSAL_GAIN_LOSS');
INSERT INTO account_mappings (id, company_id, mapping_key, account_id)
SELECT gen_random_uuid(), a.company_id, 'ASSET_OPENING', a.id
  FROM accounts a
 WHERE a.code = '3000' AND a.type = 'EQUITY'
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = a.company_id AND m.mapping_key = 'ASSET_OPENING');
-- Default category: medical equipment, five years straight line, on 1600 / 1610 / 6600.
INSERT INTO asset_categories (id, company_id, code, name, cost_account_id, accum_account_id, expense_account_id, method, useful_life_months)
SELECT gen_random_uuid(), c.id, 'MEDICAL_EQUIPMENT', 'Medical equipment', cost.id, acc.id, exp.id, 'STRAIGHT_LINE', 60
  FROM companies c
  JOIN accounts cost ON cost.company_id = c.id AND cost.code = '1600' AND cost.type = 'ASSET'
  JOIN accounts acc ON acc.company_id = c.id AND acc.code = '1610' AND acc.type = 'ASSET'
  JOIN accounts exp ON exp.company_id = c.id AND exp.code = '6600' AND exp.type = 'EXPENSE'
 WHERE NOT EXISTS (SELECT 1 FROM asset_categories x WHERE x.company_id = c.id AND x.code = 'MEDICAL_EQUIPMENT');
