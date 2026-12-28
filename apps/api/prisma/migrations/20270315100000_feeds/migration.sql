-- Increment 26: data feeds from CliniTrack, SupplyTrack and PeopleTrack (times for KPIs 1.3 and 2.1, rejection
-- categories, payer time bars, payroll salary dates and correction values, daily billing summaries, unbilled items and
-- monthly stock-outs).

-- AlterTable
ALTER TABLE "ar_claim_lines" ADD COLUMN     "rejection_category" TEXT;

-- AlterTable
ALTER TABLE "ar_claims" ADD COLUMN     "discharge_at" TIMESTAMPTZ(6),
ADD COLUMN     "dispatched_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "ar_invoices" ADD COLUMN     "clinical_signoff_at" TIMESTAMPTZ(6),
ADD COLUMN     "finalized_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "ar_payers" ADD COLUMN     "submission_window_days" INTEGER;

-- AlterTable
ALTER TABLE "pr_batches" ADD COLUMN     "correction_value" DECIMAL(20,4),
ADD COLUMN     "salary_date" DATE;

-- CreateTable
CREATE TABLE "bl_day_summaries" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "business_date" DATE NOT NULL,
    "department_code" TEXT NOT NULL,
    "department_id" UUID,
    "currency" CHAR(3) NOT NULL,
    "rendered_count" INTEGER NOT NULL,
    "billed_count" INTEGER NOT NULL,
    "rendered_value" DECIMAL(20,4) NOT NULL,
    "billed_value" DECIMAL(20,4) NOT NULL,
    "source_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bl_day_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bl_unbilled_items" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "item_ref" TEXT NOT NULL,
    "department_code" TEXT NOT NULL,
    "encounter_ref" TEXT,
    "service_code" TEXT,
    "description" TEXT NOT NULL,
    "rendered_at" TIMESTAMPTZ(6) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "value" DECIMAL(20,4) NOT NULL,
    "first_seen_on" DATE NOT NULL,
    "last_seen_on" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "cleared_on" DATE,
    "root_cause" TEXT,
    "note" TEXT,
    "noted_by" UUID,
    "noted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bl_unbilled_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sc_stock_out_summaries" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "requested" INTEGER NOT NULL,
    "incidents" INTEGER NOT NULL,
    "items" JSONB NOT NULL DEFAULT '[]',
    "source_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "sc_stock_out_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "bl_day_summaries_company_id_business_date_idx" ON "bl_day_summaries"("company_id", "business_date");

-- CreateIndex
CREATE UNIQUE INDEX "bl_day_summaries_company_id_facility_id_business_date_depar_key" ON "bl_day_summaries"("company_id", "facility_id", "business_date", "department_code");

-- CreateIndex
CREATE INDEX "bl_unbilled_items_company_id_status_idx" ON "bl_unbilled_items"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "bl_unbilled_items_company_id_facility_id_item_ref_key" ON "bl_unbilled_items"("company_id", "facility_id", "item_ref");

-- CreateIndex
CREATE UNIQUE INDEX "sc_stock_out_summaries_company_id_facility_id_period_key" ON "sc_stock_out_summaries"("company_id", "facility_id", "period");

-- Hand-written constraints
ALTER TABLE "bl_day_summaries" ADD CONSTRAINT "bl_day_summaries_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "bl_day_summaries" ADD CONSTRAINT "bl_day_summaries_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
ALTER TABLE "bl_day_summaries" ADD CONSTRAINT "bl_day_summaries_counts_check" CHECK ("rendered_count" >= 0 AND "billed_count" >= 0);
ALTER TABLE "bl_unbilled_items" ADD CONSTRAINT "bl_unbilled_items_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "bl_unbilled_items" ADD CONSTRAINT "bl_unbilled_items_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
ALTER TABLE "bl_unbilled_items" ADD CONSTRAINT "bl_unbilled_items_noted_by_fkey" FOREIGN KEY ("noted_by") REFERENCES "users"("id");
ALTER TABLE "bl_unbilled_items" ADD CONSTRAINT "bl_unbilled_items_status_check" CHECK ("status" IN ('OPEN', 'CLEARED'));
ALTER TABLE "sc_stock_out_summaries" ADD CONSTRAINT "sc_stock_out_summaries_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "sc_stock_out_summaries" ADD CONSTRAINT "sc_stock_out_summaries_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
ALTER TABLE "sc_stock_out_summaries" ADD CONSTRAINT "sc_stock_out_summaries_counts_check" CHECK ("incidents" >= 0 AND "incidents" <= "requested");
ALTER TABLE "ar_payers" ADD CONSTRAINT "ar_payers_submission_window_check" CHECK ("submission_window_days" IS NULL OR "submission_window_days" > 0);
