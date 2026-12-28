-- Increment 28: finance intelligence (runs, forecasts, findings and their history)

-- CreateEnum
CREATE TYPE "FiRunTrigger" AS ENUM ('SCHEDULED', 'MANUAL');

-- CreateEnum
CREATE TYPE "FiRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED');

-- CreateEnum
CREATE TYPE "FiForecastKind" AS ENUM ('CASH_FLOW', 'BUDGET');

-- CreateEnum
CREATE TYPE "FindingStatus" AS ENUM ('OPEN', 'ASSIGNED', 'INVESTIGATING', 'AWAITING_REVIEW', 'CLOSED');

-- CreateTable
CREATE TABLE "fi_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "run_no" TEXT NOT NULL,
    "trigger" "FiRunTrigger" NOT NULL,
    "as_of" DATE NOT NULL,
    "status" "FiRunStatus" NOT NULL DEFAULT 'QUEUED',
    "engine_version" TEXT,
    "parts" JSONB NOT NULL DEFAULT '{}',
    "input_hash" TEXT,
    "raised" INTEGER NOT NULL DEFAULT 0,
    "refreshed" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "requested_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(6),
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "fi_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fi_forecasts" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "kind" "FiForecastKind" NOT NULL,
    "as_of" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "data" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fi_forecasts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fi_findings" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "finding_no" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "rule" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "period_code" TEXT NOT NULL,
    "facility_id" UUID,
    "department_id" UUID,
    "vote_head_id" UUID,
    "account_id" UUID,
    "supplier_id" UUID,
    "payer_id" UUID,
    "source_path" TEXT,
    "currency" CHAR(3) NOT NULL,
    "exposure" DECIMAL(20,4) NOT NULL,
    "risk" TEXT NOT NULL,
    "confidence" DECIMAL(4,3) NOT NULL,
    "evidence" JSONB NOT NULL,
    "explanation" TEXT NOT NULL,
    "explanation_source" TEXT NOT NULL DEFAULT 'TEMPLATE',
    "explanation_model" TEXT,
    "recommendation" TEXT NOT NULL,
    "proposal" JSONB,
    "draft_journal_id" UUID,
    "involved_user_ids" UUID[],
    "status" "FindingStatus" NOT NULL DEFAULT 'OPEN',
    "assigned_to" UUID,
    "assigned_at" TIMESTAMPTZ(6),
    "outcome" TEXT,
    "resolution" TEXT,
    "concluded_by" UUID,
    "concluded_at" TIMESTAMPTZ(6),
    "reviewed_by" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "still_detected" BOOLEAN NOT NULL DEFAULT true,
    "first_run_id" UUID NOT NULL,
    "last_run_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "fi_findings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fi_finding_transactions" (
    "id" UUID NOT NULL,
    "finding_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "txn_date" DATE NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "fi_finding_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fi_finding_events" (
    "id" UUID NOT NULL,
    "finding_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    "note" TEXT,
    "data" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fi_finding_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fi_domain_officers" (
    "company_id" UUID NOT NULL,
    "domain" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "fi_domain_officers_pkey" PRIMARY KEY ("company_id","domain")
);

-- CreateIndex
CREATE INDEX "fi_runs_company_id_created_at_idx" ON "fi_runs"("company_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "fi_runs_company_id_run_no_key" ON "fi_runs"("company_id", "run_no");

-- CreateIndex
CREATE INDEX "fi_forecasts_company_id_kind_created_at_idx" ON "fi_forecasts"("company_id", "kind", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "fi_forecasts_run_id_kind_key" ON "fi_forecasts"("run_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "fi_findings_draft_journal_id_key" ON "fi_findings"("draft_journal_id");

-- CreateIndex
CREATE INDEX "fi_findings_company_id_status_risk_idx" ON "fi_findings"("company_id", "status", "risk");

-- CreateIndex
CREATE INDEX "fi_findings_company_id_domain_idx" ON "fi_findings"("company_id", "domain");

-- CreateIndex
CREATE UNIQUE INDEX "fi_findings_company_id_finding_no_key" ON "fi_findings"("company_id", "finding_no");

-- CreateIndex
CREATE UNIQUE INDEX "fi_findings_company_id_fingerprint_key" ON "fi_findings"("company_id", "fingerprint");

-- CreateIndex
CREATE INDEX "fi_finding_transactions_entity_type_entity_id_idx" ON "fi_finding_transactions"("entity_type", "entity_id");

-- CreateIndex
CREATE UNIQUE INDEX "fi_finding_transactions_finding_id_position_key" ON "fi_finding_transactions"("finding_id", "position");

-- CreateIndex
CREATE INDEX "fi_finding_events_finding_id_created_at_idx" ON "fi_finding_events"("finding_id", "created_at");

-- AddForeignKey
ALTER TABLE "fi_forecasts" ADD CONSTRAINT "fi_forecasts_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "fi_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fi_finding_transactions" ADD CONSTRAINT "fi_finding_transactions_finding_id_fkey" FOREIGN KEY ("finding_id") REFERENCES "fi_findings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fi_finding_events" ADD CONSTRAINT "fi_finding_events_finding_id_fkey" FOREIGN KEY ("finding_id") REFERENCES "fi_findings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Foreign keys to tables Prisma does not relate here
ALTER TABLE "fi_runs" ADD CONSTRAINT "fi_runs_company_fk" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "fi_forecasts" ADD CONSTRAINT "fi_forecasts_company_fk" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_company_fk" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_facility_fk" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_department_fk" FOREIGN KEY ("department_id") REFERENCES "departments"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_vote_head_fk" FOREIGN KEY ("vote_head_id") REFERENCES "bg_vote_heads"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_account_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_supplier_fk" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_payer_fk" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_journal_fk" FOREIGN KEY ("draft_journal_id") REFERENCES "journals"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_assignee_fk" FOREIGN KEY ("assigned_to") REFERENCES "users"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_first_run_fk" FOREIGN KEY ("first_run_id") REFERENCES "fi_runs"("id");
ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_last_run_fk" FOREIGN KEY ("last_run_id") REFERENCES "fi_runs"("id");
ALTER TABLE "fi_domain_officers" ADD CONSTRAINT "fi_domain_officers_company_fk" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "fi_domain_officers" ADD CONSTRAINT "fi_domain_officers_user_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id");

ALTER TABLE "fi_findings" ADD CONSTRAINT "fi_findings_values" CHECK (
  "exposure" > 0 AND "confidence" BETWEEN 0 AND 1
  AND "risk" IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')
  AND "domain" IN ('LEDGER', 'AP', 'AR', 'CASH', 'PAYROLL', 'DOCTORS', 'BUDGET')
  AND ("outcome" IS NULL OR "outcome" IN ('CONFIRMED', 'EXPLAINED', 'FALSE_ALARM'))
  AND ("status" NOT IN ('AWAITING_REVIEW', 'CLOSED') OR ("outcome" IS NOT NULL AND "concluded_by" IS NOT NULL))
  -- High and critical findings are closed by a second person.
  AND ("status" <> 'CLOSED' OR "risk" IN ('LOW', 'MEDIUM') OR ("reviewed_by" IS NOT NULL AND "reviewed_by" <> "concluded_by"))
  -- Nobody investigates their own work.
  AND ("assigned_to" IS NULL OR NOT "assigned_to" = ANY("involved_user_ids"))
);

-- One analysis at a time per company, and one scheduled analysis a day.
CREATE UNIQUE INDEX "fi_runs_one_active" ON "fi_runs" ("company_id") WHERE "status" IN ('QUEUED', 'RUNNING');
CREATE UNIQUE INDEX "fi_runs_one_scheduled_a_day" ON "fi_runs" ("company_id", "as_of") WHERE "trigger" = 'SCHEDULED';

-- Forecasts, source records and history never change. A finding keeps its identity, and is frozen once closed.
CREATE OR REPLACE FUNCTION ft_finding_immutable() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'fi_findings' AND TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'CLOSED' AND NEW.company_id = OLD.company_id AND NEW.finding_no = OLD.finding_no
       AND NEW.fingerprint = OLD.fingerprint AND NEW.rule = OLD.rule AND NEW.first_run_id = OLD.first_run_id THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'FT_FINDING_IMMUTABLE: % cannot be changed or deleted once recorded', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_fi_findings_immutable BEFORE UPDATE OR DELETE ON "fi_findings"
  FOR EACH ROW EXECUTE FUNCTION ft_finding_immutable();
CREATE TRIGGER trg_fi_forecasts_immutable BEFORE UPDATE OR DELETE ON "fi_forecasts"
  FOR EACH ROW EXECUTE FUNCTION ft_finding_immutable();
CREATE TRIGGER trg_fi_finding_transactions_immutable BEFORE UPDATE OR DELETE ON "fi_finding_transactions"
  FOR EACH ROW EXECUTE FUNCTION ft_finding_immutable();
CREATE TRIGGER trg_fi_finding_events_immutable BEFORE UPDATE OR DELETE ON "fi_finding_events"
  FOR EACH ROW EXECUTE FUNCTION ft_finding_immutable();
