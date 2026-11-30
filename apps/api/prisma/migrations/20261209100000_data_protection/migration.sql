-- CreateEnum
CREATE TYPE "DataRequestStatus" AS ENUM ('OPEN', 'FULFILLED', 'REJECTED');

-- CreateTable
CREATE TABLE "dp_retention_policies" (
    "record_class" TEXT NOT NULL,
    "retain_days" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,

    CONSTRAINT "dp_retention_policies_pkey" PRIMARY KEY ("record_class")
);

-- CreateTable
CREATE TABLE "dp_legal_holds" (
    "id" UUID NOT NULL,
    "company_id" UUID,
    "record_class" TEXT,
    "reason" TEXT NOT NULL,
    "placed_by" UUID NOT NULL,
    "placed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "released_by" UUID,
    "released_at" TIMESTAMPTZ(6),
    "release_note" TEXT,

    CONSTRAINT "dp_legal_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dp_retention_runs" (
    "id" UUID NOT NULL,
    "dry_run" BOOLEAN NOT NULL,
    "triggered_by" UUID NOT NULL,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),
    "results" JSONB NOT NULL DEFAULT '[]',
    "error" TEXT,

    CONSTRAINT "dp_retention_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "access_log" (
    "seq" BIGSERIAL NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actor_id" UUID NOT NULL,
    "company_id" UUID,
    "action" TEXT NOT NULL,
    "subject_type" TEXT NOT NULL,
    "subject_ref" TEXT,
    "resource" TEXT NOT NULL,
    "record_count" INTEGER NOT NULL DEFAULT 1,
    "purpose" TEXT,

    CONSTRAINT "access_log_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "dp_requests" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "subject_type" TEXT NOT NULL,
    "subject_ref" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "received_on" DATE NOT NULL,
    "due_on" DATE NOT NULL,
    "channel" TEXT,
    "details" TEXT,
    "status" "DataRequestStatus" NOT NULL DEFAULT 'OPEN',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "handled_by" UUID,
    "handled_at" TIMESTAMPTZ(6),
    "response_note" TEXT,
    "exported_at" TIMESTAMPTZ(6),

    CONSTRAINT "dp_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dp_retention_runs_started_at_idx" ON "dp_retention_runs"("started_at");

-- CreateIndex
CREATE INDEX "access_log_company_id_subject_type_subject_ref_idx" ON "access_log"("company_id", "subject_type", "subject_ref");

-- CreateIndex
CREATE INDEX "access_log_actor_id_occurred_at_idx" ON "access_log"("actor_id", "occurred_at");

-- CreateIndex
CREATE INDEX "access_log_occurred_at_idx" ON "access_log"("occurred_at");

-- CreateIndex
CREATE INDEX "dp_requests_company_id_status_due_on_idx" ON "dp_requests"("company_id", "status", "due_on");


-- ── Controls ──
ALTER TABLE "dp_retention_policies" ADD CONSTRAINT "dp_retention_policies_class_check" CHECK ("record_class" IN ('INBOX_PERSONAL_FIELDS','REPORT_FILES','ACCESS_LOG','FINANCIAL_RECORDS'));
ALTER TABLE "dp_retention_policies" ADD CONSTRAINT "dp_retention_policies_days_check" CHECK ("retain_days" >= 30);
-- Financial records are kept at least seven years (Tax Procedures Act; Companies Act).
ALTER TABLE "dp_retention_policies" ADD CONSTRAINT "dp_retention_policies_financial_check" CHECK ("record_class" <> 'FINANCIAL_RECORDS' OR "retain_days" >= 2557);

ALTER TABLE "dp_legal_holds" ADD CONSTRAINT "dp_legal_holds_release_check" CHECK ("released_at" IS NULL OR ("released_by" IS NOT NULL AND "released_by" <> "placed_by" AND "release_note" IS NOT NULL));
CREATE INDEX "dp_legal_holds_active_idx" ON "dp_legal_holds" ("record_class") WHERE "released_at" IS NULL;

ALTER TABLE "access_log" ADD CONSTRAINT "access_log_action_check" CHECK ("action" IN ('VIEW','EXPORT','DECRYPT'));
ALTER TABLE "access_log" ADD CONSTRAINT "access_log_subject_check" CHECK ("subject_type" IN ('PATIENT','EMPLOYEE','DOCTOR'));
ALTER TABLE "access_log" ADD CONSTRAINT "access_log_count_check" CHECK ("record_count" >= 0);

-- The access log is append-only: the time is the database's, rows never change, and only rows older than a year can be deleted (retention).
CREATE OR REPLACE FUNCTION ft_access_log_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.occurred_at := now();
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' AND OLD.occurred_at < now() - interval '365 days' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'FT_ACCESS_LOG_APPEND_ONLY: access_log rows cannot be % ', TG_OP USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_access_log_guard BEFORE INSERT OR UPDATE OR DELETE ON "access_log" FOR EACH ROW EXECUTE FUNCTION ft_access_log_guard();
CREATE TRIGGER trg_access_log_no_truncate BEFORE TRUNCATE ON "access_log" FOR EACH STATEMENT EXECUTE FUNCTION ft_audit_append_only();

ALTER TABLE "dp_requests" ADD CONSTRAINT "dp_requests_subject_check" CHECK ("subject_type" IN ('PATIENT','EMPLOYEE','DOCTOR'));
ALTER TABLE "dp_requests" ADD CONSTRAINT "dp_requests_kind_check" CHECK ("kind" IN ('ACCESS','RECTIFICATION','ERASURE','OBJECTION'));
ALTER TABLE "dp_requests" ADD CONSTRAINT "dp_requests_due_check" CHECK ("due_on" >= "received_on");
ALTER TABLE "dp_requests" ADD CONSTRAINT "dp_requests_closed_check" CHECK ("status" = 'OPEN' OR ("handled_by" IS NOT NULL AND "handled_at" IS NOT NULL AND "response_note" IS NOT NULL));

-- Retention markers.
ALTER TABLE "inbox_events" ADD COLUMN "redacted_at" TIMESTAMPTZ(6);
ALTER TABLE "report_runs" ADD COLUMN "purged_at" TIMESTAMPTZ(6);
-- A finished pack keeps its file until retention purges it; the fingerprint always stays.
ALTER TABLE "report_runs" DROP CONSTRAINT "report_runs_done_check";
ALTER TABLE "report_runs" ADD CONSTRAINT "report_runs_done_check" CHECK ("status" <> 'DONE' OR ("sha256" IS NOT NULL AND ("content" IS NOT NULL OR "purged_at" IS NOT NULL)));
