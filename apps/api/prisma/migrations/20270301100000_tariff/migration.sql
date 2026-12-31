-- Tariff governance (Increment 25): chargemaster, approved price versions, change requests with Tariff Committee
-- approval, item costs and staff rates for margins, the departmental review schedule and billed-price exceptions.
-- Invoice lines from CliniTrack gain the optional service code, quantity and unit price billed.

-- CreateEnum
CREATE TYPE "TariffSource" AS ENUM ('CLINITRACK', 'IMPORT', 'MANUAL');

-- CreateEnum
CREATE TYPE "TariffChangeStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'WITHDRAWN');

-- CreateEnum
CREATE TYPE "TariffCostKind" AS ENUM ('ITEM', 'STAFF', 'OTHER');

-- CreateEnum
CREATE TYPE "TariffDecision" AS ENUM ('APPROVE', 'REJECT');

-- CreateEnum
CREATE TYPE "TariffRateStatus" AS ENUM ('PROPOSED', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "ar_invoice_lines" ADD COLUMN     "quantity" DECIMAL(16,4),
ADD COLUMN     "service_code" TEXT,
ADD COLUMN     "unit_price" DECIMAL(20,4);

-- AlterTable
ALTER TABLE "ar_invoices" ADD COLUMN     "scheme_code" TEXT;

-- CreateTable
CREATE TABLE "trf_services" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "department_code" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "source" "TariffSource" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trf_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_package_components" (
    "id" UUID NOT NULL,
    "package_id" UUID NOT NULL,
    "service_code" TEXT NOT NULL,
    "quantity" DECIMAL(12,4) NOT NULL,

    CONSTRAINT "trf_package_components_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_prices" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "payer_id" UUID,
    "scheme_code" TEXT,
    "currency" TEXT NOT NULL,
    "unit_price" DECIMAL(20,4) NOT NULL,
    "effective_from" DATE NOT NULL,
    "change_request_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trf_prices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_change_requests" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "request_no" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "effective_from" DATE NOT NULL,
    "applied_from" DATE,
    "status" "TariffChangeStatus" NOT NULL DEFAULT 'DRAFT',
    "approvals_required" INTEGER,
    "review_id" UUID,
    "requested_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMPTZ(6),
    "decided_at" TIMESTAMPTZ(6),
    "published_at" TIMESTAMPTZ(6),
    "return_note" TEXT,

    CONSTRAINT "trf_change_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_change_lines" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "service_id" UUID NOT NULL,
    "payer_id" UUID,
    "scheme_code" TEXT,
    "current_price" DECIMAL(20,4),
    "proposed_price" DECIMAL(20,4) NOT NULL,
    "note" TEXT,

    CONSTRAINT "trf_change_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_cost_lines" (
    "id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "kind" "TariffCostKind" NOT NULL,
    "ref" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(12,4) NOT NULL,
    "unit_cost" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "trf_cost_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_approvals" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "decision" "TariffDecision" NOT NULL,
    "note" TEXT,
    "decided_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trf_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_item_costs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "item_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "unit_cost" DECIMAL(20,4) NOT NULL,
    "effective_from" DATE NOT NULL,
    "source" "TariffSource" NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trf_item_costs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_staff_rates" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "cadre" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "hourly_rate" DECIMAL(20,4) NOT NULL,
    "effective_from" DATE NOT NULL,
    "status" "TariffRateStatus" NOT NULL DEFAULT 'PROPOSED',
    "proposed_by" UUID NOT NULL,
    "proposed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),

    CONSTRAINT "trf_staff_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_review_schedules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "department_code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "frequency" TEXT NOT NULL,
    "first_due" DATE NOT NULL,
    "owner_user_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trf_review_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_reviews" (
    "id" UUID NOT NULL,
    "schedule_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "due_date" DATE NOT NULL,
    "completed_on" DATE,
    "completed_by" UUID,
    "outcome" TEXT,
    "notes" TEXT,

    CONSTRAINT "trf_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trf_price_exceptions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "invoice_line_id" UUID NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "invoice_date" DATE NOT NULL,
    "service_code" TEXT NOT NULL,
    "payer_id" UUID,
    "scheme_code" TEXT,
    "quantity" DECIMAL(16,4) NOT NULL,
    "billed_price" DECIMAL(20,4) NOT NULL,
    "tariff_price" DECIMAL(20,4),
    "difference" DECIMAL(20,4),
    "result" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_by" UUID,
    "resolved_at" TIMESTAMPTZ(6),
    "resolution" TEXT,

    CONSTRAINT "trf_price_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "trf_services_company_id_code_key" ON "trf_services"("company_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "trf_package_components_package_id_service_code_key" ON "trf_package_components"("package_id", "service_code");

-- CreateIndex
CREATE INDEX "trf_prices_company_id_service_id_effective_from_idx" ON "trf_prices"("company_id", "service_id", "effective_from");

-- CreateIndex
CREATE INDEX "trf_change_requests_company_id_status_idx" ON "trf_change_requests"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trf_change_requests_company_id_request_no_key" ON "trf_change_requests"("company_id", "request_no");

-- CreateIndex
CREATE UNIQUE INDEX "trf_change_lines_request_id_service_id_payer_id_scheme_code_key" ON "trf_change_lines"("request_id", "service_id", "payer_id", "scheme_code");

-- CreateIndex
CREATE UNIQUE INDEX "trf_approvals_request_id_user_id_key" ON "trf_approvals"("request_id", "user_id");

-- CreateIndex
CREATE INDEX "trf_item_costs_company_id_item_code_effective_from_idx" ON "trf_item_costs"("company_id", "item_code", "effective_from");

-- CreateIndex
CREATE INDEX "trf_staff_rates_company_id_cadre_effective_from_idx" ON "trf_staff_rates"("company_id", "cadre", "effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "trf_review_schedules_company_id_department_code_key" ON "trf_review_schedules"("company_id", "department_code");

-- CreateIndex
CREATE INDEX "trf_reviews_company_id_due_date_idx" ON "trf_reviews"("company_id", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "trf_reviews_schedule_id_due_date_key" ON "trf_reviews"("schedule_id", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "trf_price_exceptions_invoice_line_id_key" ON "trf_price_exceptions"("invoice_line_id");

-- CreateIndex
CREATE INDEX "trf_price_exceptions_company_id_status_idx" ON "trf_price_exceptions"("company_id", "status");

-- CreateIndex
CREATE INDEX "trf_price_exceptions_company_id_invoice_date_idx" ON "trf_price_exceptions"("company_id", "invoice_date");

-- AddForeignKey
ALTER TABLE "trf_package_components" ADD CONSTRAINT "trf_package_components_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "trf_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trf_prices" ADD CONSTRAINT "trf_prices_service_id_fkey" FOREIGN KEY ("service_id") REFERENCES "trf_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trf_change_lines" ADD CONSTRAINT "trf_change_lines_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "trf_change_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trf_cost_lines" ADD CONSTRAINT "trf_cost_lines_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "trf_change_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trf_approvals" ADD CONSTRAINT "trf_approvals_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "trf_change_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trf_reviews" ADD CONSTRAINT "trf_reviews_schedule_id_fkey" FOREIGN KEY ("schedule_id") REFERENCES "trf_review_schedules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One line per service, payer and scheme in a request (payer and scheme may be empty).
CREATE UNIQUE INDEX "trf_change_lines_key" ON "trf_change_lines" ("request_id", "service_id", COALESCE("payer_id", '00000000-0000-0000-0000-000000000000'::uuid), COALESCE("scheme_code", ''));

ALTER TABLE "trf_prices" ADD CONSTRAINT "trf_prices_price_ck" CHECK ("unit_price" >= 0);
ALTER TABLE "trf_change_lines" ADD CONSTRAINT "trf_change_lines_price_ck" CHECK ("proposed_price" >= 0);
ALTER TABLE "trf_cost_lines" ADD CONSTRAINT "trf_cost_lines_ck" CHECK ("quantity" > 0 AND "unit_cost" >= 0);
ALTER TABLE "trf_item_costs" ADD CONSTRAINT "trf_item_costs_ck" CHECK ("unit_cost" >= 0);
ALTER TABLE "trf_staff_rates" ADD CONSTRAINT "trf_staff_rates_ck" CHECK ("hourly_rate" >= 0 AND ("decided_by" IS NULL OR "decided_by" <> "proposed_by"));
ALTER TABLE "trf_review_schedules" ADD CONSTRAINT "trf_review_schedules_freq_ck" CHECK ("frequency" IN ('QUARTERLY', 'HALF_YEARLY', 'ANNUAL'));
ALTER TABLE "trf_price_exceptions" ADD CONSTRAINT "trf_price_exceptions_status_ck" CHECK ("status" IN ('OPEN', 'CORRECTED', 'ACCEPTED'));

-- Approved prices, committee decisions and item costs are history: never changed or deleted.
CREATE OR REPLACE FUNCTION ft_tariff_history_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: % cannot be changed or deleted', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trf_prices_immutable BEFORE UPDATE OR DELETE ON "trf_prices" FOR EACH ROW EXECUTE FUNCTION ft_tariff_history_immutable();
CREATE TRIGGER trg_trf_approvals_immutable BEFORE UPDATE OR DELETE ON "trf_approvals" FOR EACH ROW EXECUTE FUNCTION ft_tariff_history_immutable();
CREATE TRIGGER trg_trf_item_costs_immutable BEFORE UPDATE OR DELETE ON "trf_item_costs" FOR EACH ROW EXECUTE FUNCTION ft_tariff_history_immutable();

-- A decided staff rate never changes.
CREATE OR REPLACE FUNCTION ft_trf_staff_rates_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'PROPOSED' THEN
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: a decided staff rate cannot be changed or deleted';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trf_staff_rates_guard BEFORE UPDATE OR DELETE ON "trf_staff_rates" FOR EACH ROW EXECUTE FUNCTION ft_trf_staff_rates_guard();

-- A decided change request is frozen: only its publication time can be set, once. Lines and costs follow the request.
CREATE OR REPLACE FUNCTION ft_trf_change_requests_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: change requests are never deleted';
  END IF;
  IF OLD.status IN ('APPROVED', 'REJECTED', 'WITHDRAWN') THEN
    IF OLD.published_at IS NULL AND NEW.published_at IS NOT NULL
       AND (to_jsonb(NEW) - 'published_at') = (to_jsonb(OLD) - 'published_at') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: change request % is decided and cannot change', OLD.request_no;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trf_change_requests_guard BEFORE UPDATE OR DELETE ON "trf_change_requests" FOR EACH ROW EXECUTE FUNCTION ft_trf_change_requests_guard();

CREATE OR REPLACE FUNCTION ft_trf_change_lines_guard() RETURNS trigger AS $$
DECLARE st "TariffChangeStatus";
BEGIN
  SELECT status INTO st FROM trf_change_requests WHERE id = COALESCE(OLD.request_id, NEW.request_id);
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: lines can change only while the request is a draft';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trf_change_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON "trf_change_lines" FOR EACH ROW EXECUTE FUNCTION ft_trf_change_lines_guard();

CREATE OR REPLACE FUNCTION ft_trf_cost_lines_guard() RETURNS trigger AS $$
DECLARE st "TariffChangeStatus";
BEGIN
  SELECT r.status INTO st FROM trf_change_lines l JOIN trf_change_requests r ON r.id = l.request_id WHERE l.id = COALESCE(OLD.line_id, NEW.line_id);
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: costs can change only while the request is a draft';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trf_cost_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON "trf_cost_lines" FOR EACH ROW EXECUTE FUNCTION ft_trf_cost_lines_guard();

-- A completed review stays completed.
CREATE OR REPLACE FUNCTION ft_trf_reviews_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.completed_on IS NOT NULL THEN
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: a completed review cannot be changed or deleted';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trf_reviews_guard BEFORE UPDATE OR DELETE ON "trf_reviews" FOR EACH ROW EXECUTE FUNCTION ft_trf_reviews_guard();
