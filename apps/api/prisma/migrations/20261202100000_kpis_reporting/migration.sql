-- CreateEnum
CREATE TYPE "KpiSetStatus" AS ENUM ('DRAFT', 'APPROVED', 'REJECTED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "ScorecardStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "AppealStatus" AS ENUM ('OPEN', 'ACCEPTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ReportFrequency" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "ReportRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'FAILED');

-- AlterTable
ALTER TABLE "ar_claims" ADD COLUMN     "first_submitted_date" DATE,
ADD COLUMN     "line_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "query_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rejected_at" DATE,
ADD COLUMN     "rejection_resolved_at" DATE,
ADD COLUMN     "resubmit_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "submitted_by" UUID,
ADD COLUMN     "submitted_by_ref" TEXT;

-- CreateTable
CREATE TABLE "kpi_assignments" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "facility_id" UUID,
    "payer_id" UUID,
    "debtor_type" "DebtorType",
    "patients" BOOLEAN NOT NULL DEFAULT false,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kpi_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_target_sets" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "facility_id" UUID,
    "period_from" DATE NOT NULL,
    "period_to" DATE NOT NULL,
    "name" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "from_defaults" BOOLEAN NOT NULL DEFAULT false,
    "status" "KpiSetStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,

    CONSTRAINT "kpi_target_sets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_targets" (
    "id" UUID NOT NULL,
    "set_id" UUID NOT NULL,
    "kpi_code" TEXT NOT NULL,
    "target" DECIMAL(20,4) NOT NULL,
    "weight" INTEGER NOT NULL,
    "cap" DECIMAL(7,2) NOT NULL DEFAULT 120,

    CONSTRAINT "kpi_targets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_scorecards" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "facility_id" UUID,
    "period_from" DATE NOT NULL,
    "period_to" DATE NOT NULL,
    "subject_user_id" UUID,
    "target_set_id" UUID NOT NULL,
    "status" "ScorecardStatus" NOT NULL DEFAULT 'DRAFT',
    "total_score" DECIMAL(7,2),
    "rating" TEXT,
    "review_note" TEXT,
    "prepared_by" UUID NOT NULL,
    "computed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_by" UUID,
    "published_at" TIMESTAMPTZ(6),
    "appeal_until" DATE,

    CONSTRAINT "kpi_scorecards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_score_lines" (
    "id" UUID NOT NULL,
    "scorecard_id" UUID NOT NULL,
    "kpi_code" TEXT NOT NULL,
    "numerator" DECIMAL(20,4),
    "denominator" DECIMAL(20,4),
    "excluded" INTEGER NOT NULL DEFAULT 0,
    "actual" DECIMAL(20,4),
    "target" DECIMAL(20,4) NOT NULL,
    "weight" INTEGER NOT NULL,
    "cap" DECIMAL(7,2) NOT NULL,
    "score" DECIMAL(7,2),
    "manual" BOOLEAN NOT NULL DEFAULT false,
    "adjusted" BOOLEAN NOT NULL DEFAULT false,
    "evidence" JSONB NOT NULL DEFAULT '{}',
    "note" TEXT,

    CONSTRAINT "kpi_score_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_appeals" (
    "id" UUID NOT NULL,
    "scorecard_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "raised_by" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "proposed_actual" DECIMAL(20,4),
    "status" "AppealStatus" NOT NULL DEFAULT 'OPEN',
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,
    "before_actual" DECIMAL(20,4),
    "before_score" DECIMAL(7,2),
    "after_actual" DECIMAL(20,4),
    "after_score" DECIMAL(7,2),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kpi_appeals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_schedules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sections" TEXT[],
    "facility_id" UUID,
    "formats" TEXT[],
    "frequency" "ReportFrequency" NOT NULL,
    "day_of_week" INTEGER,
    "day_of_month" INTEGER,
    "time_of_day" TEXT NOT NULL DEFAULT '07:00',
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Nairobi',
    "recipients" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "owner_id" UUID NOT NULL,
    "next_run_at" TIMESTAMPTZ(6) NOT NULL,
    "last_run_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "schedule_id" UUID,
    "name" TEXT NOT NULL,
    "sections" TEXT[],
    "facility_id" UUID,
    "as_of" DATE NOT NULL,
    "format" TEXT NOT NULL,
    "status" "ReportRunStatus" NOT NULL DEFAULT 'QUEUED',
    "file_name" TEXT,
    "content_type" TEXT,
    "content" BYTEA,
    "size_bytes" INTEGER,
    "sha256" TEXT,
    "error" TEXT,
    "requested_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "report_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_forecast_items" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "expected_on" DATE NOT NULL,
    "direction" TEXT NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "description" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cb_forecast_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "kpi_assignments_company_id_role_user_id_idx" ON "kpi_assignments"("company_id", "role", "user_id");

-- CreateIndex
CREATE INDEX "kpi_target_sets_company_id_role_status_idx" ON "kpi_target_sets"("company_id", "role", "status");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_targets_set_id_kpi_code_key" ON "kpi_targets"("set_id", "kpi_code");

-- CreateIndex
CREATE INDEX "kpi_scorecards_company_id_role_period_from_idx" ON "kpi_scorecards"("company_id", "role", "period_from");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_score_lines_scorecard_id_kpi_code_key" ON "kpi_score_lines"("scorecard_id", "kpi_code");

-- CreateIndex
CREATE INDEX "kpi_appeals_scorecard_id_idx" ON "kpi_appeals"("scorecard_id");

-- CreateIndex
CREATE INDEX "report_schedules_active_next_run_at_idx" ON "report_schedules"("active", "next_run_at");

-- CreateIndex
CREATE INDEX "report_runs_company_id_created_at_idx" ON "report_runs"("company_id", "created_at");

-- CreateIndex
CREATE INDEX "cb_forecast_items_company_id_active_expected_on_idx" ON "cb_forecast_items"("company_id", "active", "expected_on");

-- AddForeignKey
ALTER TABLE "kpi_targets" ADD CONSTRAINT "kpi_targets_set_id_fkey" FOREIGN KEY ("set_id") REFERENCES "kpi_target_sets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kpi_scorecards" ADD CONSTRAINT "kpi_scorecards_target_set_id_fkey" FOREIGN KEY ("target_set_id") REFERENCES "kpi_target_sets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kpi_score_lines" ADD CONSTRAINT "kpi_score_lines_scorecard_id_fkey" FOREIGN KEY ("scorecard_id") REFERENCES "kpi_scorecards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kpi_appeals" ADD CONSTRAINT "kpi_appeals_scorecard_id_fkey" FOREIGN KEY ("scorecard_id") REFERENCES "kpi_scorecards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kpi_appeals" ADD CONSTRAINT "kpi_appeals_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "kpi_score_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "report_schedules"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------------------
-- Hand-written: backfill claim KPI facts, integrity checks and partial unique indexes.

-- Backfill from the claim and its tamper-evident audit trail (approximate for claims resubmitted before this release:
-- their first submission date is taken as the current submitted date).
UPDATE "ar_claims" c SET
  "first_submitted_date" = c."submitted_date",
  "line_count" = (SELECT count(*) FROM "ar_claim_lines" l WHERE l."claim_id" = c."id"),
  "query_count" = (SELECT count(*) FROM "audit_log" a WHERE a."entity_type" = 'claim' AND a."entity_id" = c."id"::text AND a."action" = 'AR_CLAIM_QUERIED'),
  "resubmit_count" = (SELECT count(*) FROM "audit_log" a WHERE a."entity_type" = 'claim' AND a."entity_id" = c."id"::text AND a."action" = 'AR_CLAIM_RESUBMITTED'),
  "rejected_at" = CASE WHEN c."rejected_amount" > 0 THEN c."adjudicated_at" END;
ALTER TABLE "ar_claims" ALTER COLUMN "first_submitted_date" SET NOT NULL;
ALTER TABLE "ar_claims" ADD CONSTRAINT "ar_claims_kpi_counts_check" CHECK ("query_count" >= 0 AND "resubmit_count" >= 0 AND "line_count" >= 0);

ALTER TABLE "kpi_assignments" ADD CONSTRAINT "kpi_assignments_role_check" CHECK ("role" IN ('DEBT_OFFICER','CLAIMS_OFFICER'));
ALTER TABLE "kpi_assignments" ADD CONSTRAINT "kpi_assignments_scope_check" CHECK ((("payer_id" IS NOT NULL)::int + ("debtor_type" IS NOT NULL)::int + "patients"::int) = 1);
ALTER TABLE "kpi_assignments" ADD CONSTRAINT "kpi_assignments_dates_check" CHECK ("effective_to" IS NULL OR "effective_to" >= "effective_from");
ALTER TABLE "kpi_assignments" ADD CONSTRAINT "kpi_assignments_user_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id");
ALTER TABLE "kpi_assignments" ADD CONSTRAINT "kpi_assignments_payer_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id");

ALTER TABLE "kpi_target_sets" ADD CONSTRAINT "kpi_target_sets_role_check" CHECK ("role" IN ('DEBT_MANAGER','DEBT_OFFICER','CLAIMS_MANAGER','CLAIMS_OFFICER'));
ALTER TABLE "kpi_target_sets" ADD CONSTRAINT "kpi_target_sets_period_check" CHECK ("period_to" >= "period_from");
ALTER TABLE "kpi_target_sets" ADD CONSTRAINT "kpi_target_sets_decided_check" CHECK ("status" IN ('DRAFT') OR "decided_by" IS NOT NULL);
-- One approved target set per company, role, facility (or all) and period.
CREATE UNIQUE INDEX "kpi_target_sets_one_approved" ON "kpi_target_sets" ("company_id", "role", COALESCE("facility_id", '00000000-0000-0000-0000-000000000000'::uuid), "period_from", "period_to") WHERE "status" = 'APPROVED';
ALTER TABLE "kpi_targets" ADD CONSTRAINT "kpi_targets_values_check" CHECK ("weight" >= 0 AND "weight" <= 100 AND "cap" >= 100 AND "cap" <= 200);

-- One live (draft or published) scorecard per company, role, facility, period and subject.
CREATE UNIQUE INDEX "kpi_scorecards_one_live" ON "kpi_scorecards" ("company_id", "role", COALESCE("facility_id", '00000000-0000-0000-0000-000000000000'::uuid), "period_from", "period_to", COALESCE("subject_user_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "status" <> 'SUPERSEDED';
ALTER TABLE "kpi_scorecards" ADD CONSTRAINT "kpi_scorecards_published_check" CHECK ("status" <> 'PUBLISHED' OR ("published_by" IS NOT NULL AND "published_by" <> "prepared_by"));
ALTER TABLE "kpi_score_lines" ADD CONSTRAINT "kpi_score_lines_score_check" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= "cap"));
-- One open appeal per score line.
CREATE UNIQUE INDEX "kpi_appeals_one_open" ON "kpi_appeals" ("line_id") WHERE "status" = 'OPEN';
ALTER TABLE "kpi_appeals" ADD CONSTRAINT "kpi_appeals_decided_check" CHECK ("status" = 'OPEN' OR ("decided_by" IS NOT NULL AND "decided_by" <> "raised_by"));

ALTER TABLE "report_schedules" ADD CONSTRAINT "report_schedules_when_check" CHECK (
  "time_of_day" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
  AND ("frequency" <> 'WEEKLY' OR "day_of_week" BETWEEN 1 AND 7)
  AND ("frequency" <> 'MONTHLY' OR "day_of_month" BETWEEN 1 AND 28)
  AND cardinality("sections") > 0 AND cardinality("formats") > 0);
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_format_check" CHECK ("format" IN ('PDF','XLSX'));
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_done_check" CHECK ("status" <> 'DONE' OR ("content" IS NOT NULL AND "sha256" IS NOT NULL));
-- A schedule fires once per due time even with several workers.
CREATE UNIQUE INDEX "report_runs_schedule_slot" ON "report_runs" ("schedule_id", "as_of", "format") WHERE "schedule_id" IS NOT NULL;

ALTER TABLE "cb_forecast_items" ADD CONSTRAINT "cb_forecast_items_check" CHECK ("direction" IN ('IN','OUT') AND "amount" > 0);
