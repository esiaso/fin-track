-- Increment 24: reconciliation and reporting governance (register, supporting documents, compliance calendar, cash flow classes)

-- CreateEnum
CREATE TYPE "CashFlowClass" AS ENUM ('CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH');

-- CreateEnum
CREATE TYPE "ReconFrequency" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUAL');

-- CreateEnum
CREATE TYPE "ReconStatus" AS ENUM ('DRAFT', 'PREPARED', 'REVIEWED');

-- CreateEnum
CREATE TYPE "ObligationKind" AS ENUM ('STATUTORY_RETURN', 'TAX_PAYMENT', 'MANAGEMENT_REPORT');

-- CreateEnum
CREATE TYPE "ObligationFrequency" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUAL', 'INSTALMENT_TAX');

-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "cash_flow_class" "CashFlowClass";

-- CreateTable
CREATE TABLE "doc_files" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "storage_driver" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "retain_until" DATE NOT NULL,
    "uploaded_by" UUID NOT NULL,
    "uploaded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMPTZ(6),
    "removed_by" UUID,
    "remove_reason" TEXT,

    CONSTRAINT "doc_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gl_recon_accounts" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "frequency" "ReconFrequency" NOT NULL DEFAULT 'MONTHLY',
    "preparer_id" UUID NOT NULL,
    "reviewer_id" UUID NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "gl_recon_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gl_reconciliations" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "register_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "period_id" UUID NOT NULL,
    "as_of" DATE NOT NULL,
    "ledger_balance" DECIMAL(20,4) NOT NULL,
    "supporting_balance" DECIMAL(20,4),
    "supporting_source" TEXT,
    "status" "ReconStatus" NOT NULL DEFAULT 'DRAFT',
    "prepared_by" UUID,
    "prepared_at" TIMESTAMPTZ(6),
    "reviewed_by" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "review_note" TEXT,
    "return_note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gl_reconciliations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gl_recon_items" (
    "id" UUID NOT NULL,
    "reconciliation_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "reference" TEXT,
    "amount" DECIMAL(20,4) NOT NULL,
    "item_date" DATE,
    "auto" BOOLEAN NOT NULL DEFAULT false,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gl_recon_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cmp_obligations" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "ObligationKind" NOT NULL,
    "authority" TEXT NOT NULL,
    "frequency" "ObligationFrequency" NOT NULL,
    "due_day" INTEGER NOT NULL,
    "due_months_after" INTEGER NOT NULL DEFAULT 1,
    "annual_amount" DECIMAL(20,4),
    "owner_role" TEXT,
    "owner_user_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cmp_obligations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cmp_due_items" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "obligation_id" UUID NOT NULL,
    "period_label" TEXT NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "due_date" DATE NOT NULL,
    "instalment" INTEGER,
    "amount" DECIMAL(20,4),
    "submitted_on" DATE,
    "submitted_by" UUID,
    "submitted_at" TIMESTAMPTZ(6),
    "reference" TEXT,
    "not_applicable" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cmp_due_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cmp_licences" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID,
    "name" TEXT NOT NULL,
    "authority" TEXT NOT NULL,
    "licence_no" TEXT,
    "expiry_date" DATE NOT NULL,
    "reminder_days" INTEGER NOT NULL DEFAULT 60,
    "owner_user_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cmp_licences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cmp_licence_renewals" (
    "id" UUID NOT NULL,
    "licence_id" UUID NOT NULL,
    "previous_expiry" DATE NOT NULL,
    "new_expiry" DATE NOT NULL,
    "reference" TEXT,
    "renewed_by" UUID NOT NULL,
    "renewed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cmp_licence_renewals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cmp_reminders" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "remind_key" TEXT NOT NULL,
    "recipients" TEXT[],
    "status" TEXT NOT NULL,
    "error" TEXT,
    "sent_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cmp_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "doc_files_entity_type_entity_id_idx" ON "doc_files"("entity_type", "entity_id");

-- CreateIndex
CREATE INDEX "doc_files_company_id_idx" ON "doc_files"("company_id");

-- CreateIndex
CREATE UNIQUE INDEX "gl_recon_accounts_company_id_account_id_key" ON "gl_recon_accounts"("company_id", "account_id");

-- CreateIndex
CREATE INDEX "gl_reconciliations_company_id_period_id_idx" ON "gl_reconciliations"("company_id", "period_id");

-- CreateIndex
CREATE UNIQUE INDEX "gl_reconciliations_register_id_period_id_key" ON "gl_reconciliations"("register_id", "period_id");

-- CreateIndex
CREATE INDEX "gl_recon_items_reconciliation_id_idx" ON "gl_recon_items"("reconciliation_id");

-- CreateIndex
CREATE UNIQUE INDEX "cmp_obligations_company_id_code_key" ON "cmp_obligations"("company_id", "code");

-- CreateIndex
CREATE INDEX "cmp_due_items_company_id_due_date_idx" ON "cmp_due_items"("company_id", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "cmp_due_items_obligation_id_period_label_key" ON "cmp_due_items"("obligation_id", "period_label");

-- CreateIndex
CREATE INDEX "cmp_licences_company_id_expiry_date_idx" ON "cmp_licences"("company_id", "expiry_date");

-- CreateIndex
CREATE INDEX "cmp_licence_renewals_licence_id_idx" ON "cmp_licence_renewals"("licence_id");

-- CreateIndex
CREATE UNIQUE INDEX "cmp_reminders_kind_entity_id_remind_key_key" ON "cmp_reminders"("kind", "entity_id", "remind_key");

-- AddForeignKey
ALTER TABLE "gl_reconciliations" ADD CONSTRAINT "gl_reconciliations_register_id_fkey" FOREIGN KEY ("register_id") REFERENCES "gl_recon_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gl_recon_items" ADD CONSTRAINT "gl_recon_items_reconciliation_id_fkey" FOREIGN KEY ("reconciliation_id") REFERENCES "gl_reconciliations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cmp_due_items" ADD CONSTRAINT "cmp_due_items_obligation_id_fkey" FOREIGN KEY ("obligation_id") REFERENCES "cmp_obligations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cmp_licence_renewals" ADD CONSTRAINT "cmp_licence_renewals_licence_id_fkey" FOREIGN KEY ("licence_id") REFERENCES "cmp_licences"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Foreign keys to existing tables (kept out of the Prisma relations, as in earlier increments).
ALTER TABLE "doc_files" ADD CONSTRAINT "doc_files_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "doc_files" ADD CONSTRAINT "doc_files_uploader_fkey" FOREIGN KEY ("uploaded_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "gl_recon_accounts" ADD CONSTRAINT "gl_recon_accounts_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "gl_recon_accounts" ADD CONSTRAINT "gl_recon_accounts_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "gl_recon_accounts" ADD CONSTRAINT "gl_recon_accounts_preparer_fkey" FOREIGN KEY ("preparer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "gl_recon_accounts" ADD CONSTRAINT "gl_recon_accounts_reviewer_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "gl_reconciliations" ADD CONSTRAINT "gl_reconciliations_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "gl_reconciliations" ADD CONSTRAINT "gl_reconciliations_period_fkey" FOREIGN KEY ("period_id") REFERENCES "fiscal_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cmp_obligations" ADD CONSTRAINT "cmp_obligations_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cmp_obligations" ADD CONSTRAINT "cmp_obligations_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cmp_licences" ADD CONSTRAINT "cmp_licences_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cmp_licences" ADD CONSTRAINT "cmp_licences_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cmp_licences" ADD CONSTRAINT "cmp_licences_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Checks.
ALTER TABLE "doc_files" ADD CONSTRAINT "doc_files_size" CHECK ("size_bytes" > 0);
ALTER TABLE "doc_files" ADD CONSTRAINT "doc_files_entity_type" CHECK ("entity_type" IN ('JOURNAL', 'RECONCILIATION', 'COMPLIANCE_ITEM', 'LICENCE'));
-- The reviewer of an account's reconciliation is never its preparer, in the register and on each reconciliation.
ALTER TABLE "gl_recon_accounts" ADD CONSTRAINT "gl_recon_accounts_sod" CHECK ("preparer_id" <> "reviewer_id");
ALTER TABLE "gl_reconciliations" ADD CONSTRAINT "gl_reconciliations_sod" CHECK ("reviewed_by" IS NULL OR "reviewed_by" <> "prepared_by");
ALTER TABLE "cmp_obligations" ADD CONSTRAINT "cmp_obligations_due_day" CHECK ("due_day" BETWEEN 1 AND 31 AND "due_months_after" BETWEEN 0 AND 12);
ALTER TABLE "cmp_licences" ADD CONSTRAINT "cmp_licences_reminder_days" CHECK ("reminder_days" BETWEEN 0 AND 365);

-- Supporting documents are evidence: a row is never deleted and its file details never change. Only a removal
-- (hiding the file, with who and why) may be recorded, once.
CREATE OR REPLACE FUNCTION ft_doc_files_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FT_DOCUMENT_IMMUTABLE: supporting documents are never deleted';
  END IF;
  IF OLD.removed_at IS NOT NULL
     OR NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.entity_type IS DISTINCT FROM OLD.entity_type OR NEW.entity_id IS DISTINCT FROM OLD.entity_id
     OR NEW.file_name IS DISTINCT FROM OLD.file_name OR NEW.sha256 IS DISTINCT FROM OLD.sha256 OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
     OR NEW.storage_driver IS DISTINCT FROM OLD.storage_driver OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.retain_until IS DISTINCT FROM OLD.retain_until
     OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by OR NEW.uploaded_at IS DISTINCT FROM OLD.uploaded_at THEN
    RAISE EXCEPTION 'FT_DOCUMENT_IMMUTABLE: a stored document cannot be changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_doc_files_guard BEFORE UPDATE OR DELETE ON "doc_files" FOR EACH ROW EXECUTE FUNCTION ft_doc_files_guard();

-- A reviewed reconciliation is frozen; it can only be reopened (back to DRAFT). Explaining items change only while
-- their reconciliation is a draft.
CREATE OR REPLACE FUNCTION ft_gl_reconciliation_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FT_RECONCILIATION_FROZEN: reconciliations are never deleted';
  END IF;
  IF OLD.status = 'REVIEWED' AND NEW.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'FT_RECONCILIATION_FROZEN: a reviewed reconciliation can only be reopened';
  END IF;
  IF OLD.status <> 'DRAFT' AND NEW.status = OLD.status THEN
    RAISE EXCEPTION 'FT_RECONCILIATION_FROZEN: return the reconciliation to draft before changing it';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_gl_reconciliations_guard BEFORE UPDATE OR DELETE ON "gl_reconciliations" FOR EACH ROW EXECUTE FUNCTION ft_gl_reconciliation_guard();

CREATE OR REPLACE FUNCTION ft_gl_recon_items_guard() RETURNS trigger AS $$
DECLARE st "ReconStatus";
BEGIN
  SELECT status INTO st FROM gl_reconciliations WHERE id = COALESCE(NEW.reconciliation_id, OLD.reconciliation_id);
  IF st IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'FT_RECONCILIATION_FROZEN: items change only while the reconciliation is a draft';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_gl_recon_items_guard BEFORE INSERT OR UPDATE OR DELETE ON "gl_recon_items" FOR EACH ROW EXECUTE FUNCTION ft_gl_recon_items_guard();

-- A recorded submission (date and reference) is evidence for KPI 5.3 and is never changed; due items are not deleted.
CREATE OR REPLACE FUNCTION ft_cmp_due_items_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FT_SUBMISSION_RECORDED: due items are never deleted';
  END IF;
  IF OLD.submitted_on IS NOT NULL AND (NEW.submitted_on IS DISTINCT FROM OLD.submitted_on OR NEW.reference IS DISTINCT FROM OLD.reference
     OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by OR NEW.due_date IS DISTINCT FROM OLD.due_date OR NEW.not_applicable IS DISTINCT FROM OLD.not_applicable) THEN
    RAISE EXCEPTION 'FT_SUBMISSION_RECORDED: a recorded submission cannot be changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_cmp_due_items_guard BEFORE UPDATE OR DELETE ON "cmp_due_items" FOR EACH ROW EXECUTE FUNCTION ft_cmp_due_items_guard();

CREATE OR REPLACE FUNCTION ft_cmp_history_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'FT_SUBMISSION_RECORDED: % cannot be changed or deleted once recorded', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_cmp_licence_renewals_immutable BEFORE UPDATE OR DELETE ON "cmp_licence_renewals" FOR EACH ROW EXECUTE FUNCTION ft_cmp_history_immutable();
