-- Increment 3: receivables, claims & collections
-- CreateEnum
CREATE TYPE "DebtorType" AS ENUM ('SHA', 'PRIVATE_INSURER', 'CORPORATE', 'GOVERNMENT', 'PATIENT', 'DONOR', 'STAFF');

-- CreateEnum
CREATE TYPE "ArParty" AS ENUM ('PAYER', 'PATIENT');

-- CreateEnum
CREATE TYPE "ClaimStatus" AS ENUM ('SUBMITTED', 'ACKNOWLEDGED', 'QUERIED', 'RESUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CLOSED');

-- CreateEnum
CREATE TYPE "ClaimLineStatus" AS ENUM ('PENDING', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "RemittanceStatus" AS ENUM ('UNALLOCATED', 'PARTIALLY_ALLOCATED', 'ALLOCATED');

-- CreateEnum
CREATE TYPE "WriteOffStatus" AS ENUM ('REQUESTED', 'POSTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateEnum
CREATE TYPE "PromiseStatus" AS ENUM ('OPEN', 'KEPT', 'BROKEN', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CollectionActivityType" AS ENUM ('CALL', 'EMAIL', 'SMS', 'LETTER', 'VISIT', 'STATEMENT_SENT', 'ESCALATION');

-- CreateEnum
CREATE TYPE "ProvisionRunStatus" AS ENUM ('DRAFT', 'POSTED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ControlAccountType" ADD VALUE 'UNAPPLIED_RECEIPTS';
ALTER TYPE "ControlAccountType" ADD VALUE 'AR_ALLOWANCE';

-- CreateTable
CREATE TABLE "ar_payers" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "DebtorType" NOT NULL,
    "credit_terms_days" INTEGER NOT NULL DEFAULT 30,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_payers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_invoices" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "source_entity_id" TEXT NOT NULL,
    "source_version" INTEGER NOT NULL,
    "invoice_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "debtor_type" "DebtorType" NOT NULL,
    "payer_id" UUID,
    "patient_ref" TEXT,
    "member_ref" TEXT,
    "encounter_ref" TEXT,
    "total" DECIMAL(20,4) NOT NULL,
    "status" "DocStatus" NOT NULL DEFAULT 'POSTED',
    "journal_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_invoice_lines" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "source_line_id" TEXT NOT NULL,
    "service_line" TEXT NOT NULL,
    "revenue_key" TEXT NOT NULL,
    "department_id" UUID,
    "amount" DECIMAL(20,4) NOT NULL,
    "doctor_ref" TEXT,

    CONSTRAINT "ar_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_items" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "party" "ArParty" NOT NULL,
    "debtor_type" "DebtorType" NOT NULL,
    "payer_id" UUID,
    "patient_ref" TEXT,
    "currency" CHAR(3) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "amount_settled" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "amount_credited" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "amount_written_off" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "amount_transferred" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "transferred_from_id" UUID,
    "status" "DocStatus" NOT NULL DEFAULT 'POSTED',
    "control_state" "ControlState" NOT NULL DEFAULT 'NONE',
    "due_date" DATE NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_claims" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "payer_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "claim_number" TEXT NOT NULL,
    "status" "ClaimStatus" NOT NULL DEFAULT 'SUBMITTED',
    "submitted_date" DATE NOT NULL,
    "adjudicated_at" DATE,
    "payer_reference" TEXT,
    "claimed_amount" DECIMAL(20,4) NOT NULL,
    "approved_amount" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "rejected_amount" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "last_note" TEXT,
    "source_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ar_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_claim_lines" (
    "id" UUID NOT NULL,
    "claim_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "claimed_amount" DECIMAL(20,4) NOT NULL,
    "approved_amount" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "rejected_amount" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "status" "ClaimLineStatus" NOT NULL DEFAULT 'PENDING',
    "reason_code" TEXT,

    CONSTRAINT "ar_claim_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_remittances" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID,
    "party" "ArParty" NOT NULL,
    "payer_id" UUID,
    "patient_ref" TEXT,
    "reference" TEXT NOT NULL,
    "received_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "amount_allocated" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "method" "PaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER',
    "bank_mapping_key" TEXT NOT NULL DEFAULT 'BANK:DEFAULT',
    "status" "RemittanceStatus" NOT NULL DEFAULT 'UNALLOCATED',
    "journal_id" UUID,
    "source_system" TEXT,
    "source_entity_id" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_remittances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_remittance_lines" (
    "id" UUID NOT NULL,
    "remittance_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "invoice_number" TEXT NOT NULL,
    "source_line_id" TEXT,
    "claim_number" TEXT,
    "amount" DECIMAL(20,4) NOT NULL,
    "matched_amount" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "match_note" TEXT,

    CONSTRAINT "ar_remittance_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_allocations" (
    "id" UUID NOT NULL,
    "remittance_id" UUID NOT NULL,
    "remittance_line_id" UUID,
    "item_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMPTZ(6),
    "reversed_by" UUID,
    "reversal_reason" TEXT,
    "reversal_journal_id" UUID,

    CONSTRAINT "ar_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_credit_notes" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "credit_number" TEXT NOT NULL,
    "credit_date" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "total" DECIMAL(20,4) NOT NULL,
    "journal_id" UUID NOT NULL,
    "source_entity_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_credit_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_credit_note_lines" (
    "id" UUID NOT NULL,
    "credit_note_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "ar_credit_note_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_write_offs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "WriteOffStatus" NOT NULL DEFAULT 'REQUESTED',
    "requested_by" UUID NOT NULL,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,
    "journal_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_write_offs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_disputes" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "party" "ArParty" NOT NULL,
    "reason" TEXT NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "status" "DisputeStatus" NOT NULL DEFAULT 'OPEN',
    "opened_by" UUID NOT NULL,
    "resolved_by" UUID,
    "resolved_at" TIMESTAMPTZ(6),
    "resolution" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_promises" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "party" "ArParty" NOT NULL,
    "payer_id" UUID,
    "patient_ref" TEXT,
    "amount" DECIMAL(20,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "promised_date" DATE NOT NULL,
    "status" "PromiseStatus" NOT NULL DEFAULT 'OPEN',
    "collected" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "evaluated_at" TIMESTAMPTZ(6),

    CONSTRAINT "ar_promises_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_collection_activities" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "party" "ArParty" NOT NULL,
    "payer_id" UUID,
    "patient_ref" TEXT,
    "type" "CollectionActivityType" NOT NULL,
    "note" TEXT NOT NULL,
    "next_action_date" DATE,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_collection_activities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_provision_rates" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "debtor_type" "DebtorType" NOT NULL,
    "bucket" TEXT NOT NULL,
    "rate" DECIMAL(7,6) NOT NULL,

    CONSTRAINT "ar_provision_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_provision_runs" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "as_of_date" DATE NOT NULL,
    "status" "ProvisionRunStatus" NOT NULL DEFAULT 'DRAFT',
    "required" DECIMAL(20,4) NOT NULL,
    "existing" DECIMAL(20,4) NOT NULL,
    "delta" DECIMAL(20,4) NOT NULL,
    "details" JSONB NOT NULL,
    "created_by" UUID NOT NULL,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "journal_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_provision_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ar_payers_company_id_code_key" ON "ar_payers"("company_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "ar_invoices_journal_id_key" ON "ar_invoices"("journal_id");

-- CreateIndex
CREATE INDEX "ar_invoices_company_id_invoice_number_idx" ON "ar_invoices"("company_id", "invoice_number");

-- CreateIndex
CREATE INDEX "ar_invoices_company_id_patient_ref_idx" ON "ar_invoices"("company_id", "patient_ref");

-- CreateIndex
CREATE UNIQUE INDEX "ar_invoices_company_id_source_entity_id_source_version_key" ON "ar_invoices"("company_id", "source_entity_id", "source_version");

-- CreateIndex
CREATE UNIQUE INDEX "ar_invoice_lines_invoice_id_source_line_id_key" ON "ar_invoice_lines"("invoice_id", "source_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_invoice_lines_invoice_id_line_no_key" ON "ar_invoice_lines"("invoice_id", "line_no");

-- CreateIndex
CREATE INDEX "ar_items_company_id_party_payer_id_status_idx" ON "ar_items"("company_id", "party", "payer_id", "status");

-- CreateIndex
CREATE INDEX "ar_items_company_id_patient_ref_idx" ON "ar_items"("company_id", "patient_ref");

-- CreateIndex
CREATE INDEX "ar_items_invoice_id_idx" ON "ar_items"("invoice_id");

-- CreateIndex
CREATE INDEX "ar_claims_company_id_status_idx" ON "ar_claims"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ar_claims_company_id_claim_number_key" ON "ar_claims"("company_id", "claim_number");

-- CreateIndex
CREATE UNIQUE INDEX "ar_claim_lines_claim_id_item_id_key" ON "ar_claim_lines"("claim_id", "item_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_remittances_journal_id_key" ON "ar_remittances"("journal_id");

-- CreateIndex
CREATE INDEX "ar_remittances_company_id_status_idx" ON "ar_remittances"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ar_remittances_company_id_party_reference_key" ON "ar_remittances"("company_id", "party", "reference");

-- CreateIndex
CREATE UNIQUE INDEX "ar_remittance_lines_remittance_id_line_no_key" ON "ar_remittance_lines"("remittance_id", "line_no");

-- CreateIndex
CREATE INDEX "ar_allocations_item_id_idx" ON "ar_allocations"("item_id");

-- CreateIndex
CREATE INDEX "ar_allocations_remittance_id_idx" ON "ar_allocations"("remittance_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_credit_notes_journal_id_key" ON "ar_credit_notes"("journal_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_credit_notes_company_id_credit_number_key" ON "ar_credit_notes"("company_id", "credit_number");

-- CreateIndex
CREATE UNIQUE INDEX "ar_write_offs_journal_id_key" ON "ar_write_offs"("journal_id");

-- CreateIndex
CREATE INDEX "ar_write_offs_company_id_status_idx" ON "ar_write_offs"("company_id", "status");

-- CreateIndex
CREATE INDEX "ar_disputes_company_id_status_idx" ON "ar_disputes"("company_id", "status");

-- CreateIndex
CREATE INDEX "ar_promises_company_id_status_idx" ON "ar_promises"("company_id", "status");

-- CreateIndex
CREATE INDEX "ar_collection_activities_company_id_payer_id_idx" ON "ar_collection_activities"("company_id", "payer_id");

-- CreateIndex
CREATE INDEX "ar_collection_activities_company_id_patient_ref_idx" ON "ar_collection_activities"("company_id", "patient_ref");

-- CreateIndex
CREATE UNIQUE INDEX "ar_provision_rates_company_id_debtor_type_bucket_key" ON "ar_provision_rates"("company_id", "debtor_type", "bucket");

-- CreateIndex
CREATE UNIQUE INDEX "ar_provision_runs_journal_id_key" ON "ar_provision_runs"("journal_id");

-- CreateIndex
CREATE INDEX "ar_provision_runs_company_id_status_idx" ON "ar_provision_runs"("company_id", "status");

-- AddForeignKey
ALTER TABLE "ar_invoices" ADD CONSTRAINT "ar_invoices_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_invoice_lines" ADD CONSTRAINT "ar_invoice_lines_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "ar_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_items" ADD CONSTRAINT "ar_items_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "ar_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_items" ADD CONSTRAINT "ar_items_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "ar_invoice_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_items" ADD CONSTRAINT "ar_items_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_items" ADD CONSTRAINT "ar_items_transferred_from_id_fkey" FOREIGN KEY ("transferred_from_id") REFERENCES "ar_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_claims" ADD CONSTRAINT "ar_claims_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_claims" ADD CONSTRAINT "ar_claims_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "ar_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_claim_lines" ADD CONSTRAINT "ar_claim_lines_claim_id_fkey" FOREIGN KEY ("claim_id") REFERENCES "ar_claims"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_claim_lines" ADD CONSTRAINT "ar_claim_lines_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "ar_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_remittance_lines" ADD CONSTRAINT "ar_remittance_lines_remittance_id_fkey" FOREIGN KEY ("remittance_id") REFERENCES "ar_remittances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_allocations" ADD CONSTRAINT "ar_allocations_remittance_id_fkey" FOREIGN KEY ("remittance_id") REFERENCES "ar_remittances"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_allocations" ADD CONSTRAINT "ar_allocations_remittance_line_id_fkey" FOREIGN KEY ("remittance_line_id") REFERENCES "ar_remittance_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_allocations" ADD CONSTRAINT "ar_allocations_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "ar_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_credit_notes" ADD CONSTRAINT "ar_credit_notes_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "ar_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_credit_note_lines" ADD CONSTRAINT "ar_credit_note_lines_credit_note_id_fkey" FOREIGN KEY ("credit_note_id") REFERENCES "ar_credit_notes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_credit_note_lines" ADD CONSTRAINT "ar_credit_note_lines_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "ar_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_write_offs" ADD CONSTRAINT "ar_write_offs_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "ar_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_disputes" ADD CONSTRAINT "ar_disputes_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "ar_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── Sub-ledger integrity guards (final line of defence behind row locks) ─────────────
ALTER TABLE "ar_items"
  ADD CONSTRAINT "ar_items_amounts_nonneg" CHECK ("amount" >= 0 AND "amount_settled" >= 0 AND "amount_credited" >= 0 AND "amount_written_off" >= 0 AND "amount_transferred" >= 0),
  ADD CONSTRAINT "ar_items_not_over_settled" CHECK ("amount_settled" + "amount_credited" + "amount_written_off" + "amount_transferred" <= "amount"),
  ADD CONSTRAINT "ar_items_party_ref" CHECK (("party" = 'PAYER' AND "payer_id" IS NOT NULL) OR ("party" = 'PATIENT' AND "patient_ref" IS NOT NULL));

ALTER TABLE "ar_invoice_lines" ADD CONSTRAINT "ar_invoice_lines_amount_nonneg" CHECK ("amount" >= 0);

ALTER TABLE "ar_remittances"
  ADD CONSTRAINT "ar_remittances_amount_pos" CHECK ("amount" > 0),
  ADD CONSTRAINT "ar_remittances_not_over_allocated" CHECK ("amount_allocated" >= 0 AND "amount_allocated" <= "amount"),
  ADD CONSTRAINT "ar_remittances_party_ref" CHECK (("party" = 'PAYER' AND "payer_id" IS NOT NULL) OR ("party" = 'PATIENT' AND "patient_ref" IS NOT NULL));

ALTER TABLE "ar_remittance_lines" ADD CONSTRAINT "ar_remittance_lines_matched" CHECK ("amount" >= 0 AND "matched_amount" >= 0 AND "matched_amount" <= "amount");
ALTER TABLE "ar_allocations" ADD CONSTRAINT "ar_allocations_amount_pos" CHECK ("amount" > 0);
ALTER TABLE "ar_credit_note_lines" ADD CONSTRAINT "ar_credit_note_lines_amount_pos" CHECK ("amount" > 0);
ALTER TABLE "ar_write_offs" ADD CONSTRAINT "ar_write_offs_amount_pos" CHECK ("amount" > 0);
ALTER TABLE "ar_promises" ADD CONSTRAINT "ar_promises_amount_pos" CHECK ("amount" > 0);
ALTER TABLE "ar_claim_lines" ADD CONSTRAINT "ar_claim_lines_amounts" CHECK ("claimed_amount" >= 0 AND "approved_amount" >= 0 AND "rejected_amount" >= 0 AND "approved_amount" + "rejected_amount" <= "claimed_amount");
ALTER TABLE "ar_provision_rates" ADD CONSTRAINT "ar_provision_rates_range" CHECK ("rate" >= 0 AND "rate" <= 1);
