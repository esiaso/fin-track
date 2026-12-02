-- CreateEnum
CREATE TYPE "FopTargetStatus" AS ENUM ('DRAFT', 'APPROVED', 'REJECTED', 'SUPERSEDED');

-- CreateTable
CREATE TABLE "fop_owners" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID,
    "kpi_code" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "assigned_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fop_owners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fop_targets" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID,
    "kpi_code" TEXT NOT NULL,
    "target" DECIMAL(20,4) NOT NULL,
    "amber" DECIMAL(20,4) NOT NULL,
    "effective_from" DATE NOT NULL,
    "status" "FopTargetStatus" NOT NULL DEFAULT 'DRAFT',
    "note" TEXT,
    "proposed_by" UUID NOT NULL,
    "proposed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,

    CONSTRAINT "fop_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fop_results" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "scope_key" TEXT NOT NULL,
    "kpi_code" TEXT NOT NULL,
    "frequency" TEXT NOT NULL,
    "period_key" TEXT NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "status" TEXT NOT NULL,
    "numerator" DECIMAL(20,4),
    "denominator" DECIMAL(20,4),
    "value" DECIMAL(20,4),
    "target" DECIMAL(20,4),
    "amber" DECIMAL(20,4),
    "target_id" UUID,
    "rag" TEXT NOT NULL,
    "owner_user_id" UUID,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "frozen_by" UUID NOT NULL,
    "frozen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fop_results_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "fop_owners_company_id_kpi_code_idx" ON "fop_owners"("company_id", "kpi_code");

-- CreateIndex
CREATE INDEX "fop_targets_company_id_kpi_code_status_idx" ON "fop_targets"("company_id", "kpi_code", "status");

-- CreateIndex
CREATE INDEX "fop_results_company_id_kpi_code_frequency_period_start_idx" ON "fop_results"("company_id", "kpi_code", "frequency", "period_start");

-- CreateIndex
CREATE UNIQUE INDEX "fop_results_company_id_scope_key_kpi_code_frequency_period__key" ON "fop_results"("company_id", "scope_key", "kpi_code", "frequency", "period_key");

-- Foreign keys (kept out of the Prisma schema, as in earlier increments)
ALTER TABLE "fop_owners" ADD CONSTRAINT "fop_owners_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fop_owners" ADD CONSTRAINT "fop_owners_user_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fop_owners" ADD CONSTRAINT "fop_owners_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fop_targets" ADD CONSTRAINT "fop_targets_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fop_targets" ADD CONSTRAINT "fop_targets_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fop_results" ADD CONSTRAINT "fop_results_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A target's amber band is never negative; an owner's end date is never before the start.
ALTER TABLE "fop_targets" ADD CONSTRAINT "fop_targets_amber_check" CHECK ("amber" >= 0);
ALTER TABLE "fop_owners" ADD CONSTRAINT "fop_owners_dates_check" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from");

-- Frozen results are history: no updates or deletes.
CREATE OR REPLACE FUNCTION fop_results_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'FT_FOP_RESULT_FROZEN: frozen KPI results cannot be changed or deleted' USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_fop_results_immutable BEFORE UPDATE OR DELETE ON "fop_results" FOR EACH ROW EXECUTE FUNCTION fop_results_immutable();
