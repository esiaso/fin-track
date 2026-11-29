-- CreateEnum
CREATE TYPE "BankAccountKind" AS ENUM ('BANK', 'MPESA', 'CASH', 'CARD');

-- CreateEnum
CREATE TYPE "StatementFormat" AS ENUM ('CSV', 'MPESA_CSV', 'MT940', 'JSON');

-- CreateEnum
CREATE TYPE "StatementLineStatus" AS ENUM ('UNMATCHED', 'PROPOSED', 'MATCHED');

-- CreateEnum
CREATE TYPE "CbMatchKind" AS ENUM ('AUTO', 'MANUAL', 'BANK_ENTRY', 'OPENING');

-- CreateEnum
CREATE TYPE "CbMatchStatus" AS ENUM ('PROPOSED', 'CONFIRMED', 'REJECTED', 'UNMATCHED');

-- CreateEnum
CREATE TYPE "CbRuleKind" AS ENUM ('REFERENCE', 'GROUP', 'AMOUNT_DATE', 'BANK_CHARGE');

-- CreateEnum
CREATE TYPE "CbDocStatus" AS ENUM ('DRAFT', 'POSTED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CbReconStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('DRAFT', 'APPROVED', 'PAID', 'FAILED', 'REJECTED');

-- AlterTable
ALTER TABLE "ar_remittances" ADD COLUMN     "amount_refunded" DECIMAL(20,4) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "cb_bank_accounts" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "BankAccountKind" NOT NULL DEFAULT 'BANK',
    "bank_name" TEXT,
    "branch" TEXT,
    "account_no_last4" TEXT,
    "currency" CHAR(3) NOT NULL,
    "facility_id" UUID,
    "stale_days" INTEGER NOT NULL DEFAULT 30,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cb_bank_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_statements" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "statement_ref" TEXT NOT NULL,
    "format" "StatementFormat" NOT NULL,
    "file_name" TEXT,
    "file_hash" TEXT NOT NULL,
    "period_from" DATE NOT NULL,
    "period_to" DATE NOT NULL,
    "opening_balance" DECIMAL(20,4) NOT NULL,
    "closing_balance" DECIMAL(20,4) NOT NULL,
    "total_in" DECIMAL(20,4) NOT NULL,
    "total_out" DECIMAL(20,4) NOT NULL,
    "line_count" INTEGER NOT NULL,
    "continuity_diff" DECIMAL(20,4),
    "imported_by" UUID NOT NULL,
    "imported_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cb_statements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_statement_lines" (
    "id" UUID NOT NULL,
    "statement_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "txn_date" DATE NOT NULL,
    "value_date" DATE,
    "amount" DECIMAL(20,4) NOT NULL,
    "reference" TEXT,
    "description" TEXT NOT NULL,
    "counterparty" TEXT,
    "bank_txn_id" TEXT,
    "balance" DECIMAL(20,4),
    "status" "StatementLineStatus" NOT NULL DEFAULT 'UNMATCHED',

    CONSTRAINT "cb_statement_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_match_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "bank_account_id" UUID,
    "name" TEXT NOT NULL,
    "kind" "CbRuleKind" NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "date_window_days" INTEGER NOT NULL DEFAULT 5,
    "auto_confirm" BOOLEAN NOT NULL DEFAULT true,
    "keywords" TEXT,
    "offset_account_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cb_match_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_matches" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "kind" "CbMatchKind" NOT NULL,
    "status" "CbMatchStatus" NOT NULL,
    "rule_id" UUID,
    "match_key" TEXT,
    "cleared_on" DATE NOT NULL,
    "statement_total" DECIMAL(20,4) NOT NULL,
    "gl_total" DECIMAL(20,4) NOT NULL,
    "note" TEXT,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_by" UUID,
    "confirmed_at" TIMESTAMPTZ(6),
    "closed_by" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "close_reason" TEXT,

    CONSTRAINT "cb_matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_match_items" (
    "id" UUID NOT NULL,
    "match_id" UUID NOT NULL,
    "statement_line_id" UUID,
    "journal_line_id" UUID,
    "amount" DECIMAL(20,4) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "cb_match_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_bank_entries" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "entry_no" TEXT NOT NULL,
    "entry_date" DATE NOT NULL,
    "offset_account_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "description" TEXT NOT NULL,
    "status" "CbDocStatus" NOT NULL DEFAULT 'DRAFT',
    "rule_id" UUID,
    "match_id" UUID NOT NULL,
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "cb_bank_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_transfers" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "transfer_no" TEXT NOT NULL,
    "from_bank_account_id" UUID NOT NULL,
    "to_bank_account_id" UUID NOT NULL,
    "transfer_date" DATE NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "reference" TEXT NOT NULL,
    "description" TEXT,
    "status" "CbDocStatus" NOT NULL DEFAULT 'DRAFT',
    "journal_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "cb_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cb_reconciliations" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "statement_id" UUID NOT NULL,
    "as_of_date" DATE NOT NULL,
    "statement_balance" DECIMAL(20,4) NOT NULL,
    "gl_balance" DECIMAL(20,4) NOT NULL,
    "deposits_in_transit" DECIMAL(20,4) NOT NULL,
    "unpresented_payments" DECIMAL(20,4) NOT NULL,
    "unrecorded_credits" DECIMAL(20,4) NOT NULL,
    "unrecorded_debits" DECIMAL(20,4) NOT NULL,
    "adjusted_bank" DECIMAL(20,4) NOT NULL,
    "adjusted_book" DECIMAL(20,4) NOT NULL,
    "difference" DECIMAL(20,4) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "status" "CbReconStatus" NOT NULL DEFAULT 'SUBMITTED',
    "note" TEXT,
    "prepared_by" UUID NOT NULL,
    "prepared_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "cb_reconciliations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_refunds" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "remittance_id" UUID NOT NULL,
    "refund_no" TEXT NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "method" "PaymentMethod" NOT NULL DEFAULT 'BANK_TRANSFER',
    "bank_mapping_key" TEXT NOT NULL DEFAULT 'BANK:DEFAULT',
    "status" "RefundStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "paid_by" UUID,
    "paid_at" TIMESTAMPTZ(6),
    "bank_reference" TEXT,
    "journal_id" UUID,
    "failure_reason" TEXT,

    CONSTRAINT "ar_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cb_bank_accounts_account_id_key" ON "cb_bank_accounts"("account_id");

-- CreateIndex
CREATE UNIQUE INDEX "cb_bank_accounts_company_id_code_key" ON "cb_bank_accounts"("company_id", "code");

-- CreateIndex
CREATE INDEX "cb_statements_bank_account_id_period_to_idx" ON "cb_statements"("bank_account_id", "period_to");

-- CreateIndex
CREATE UNIQUE INDEX "cb_statements_bank_account_id_statement_ref_key" ON "cb_statements"("bank_account_id", "statement_ref");

-- CreateIndex
CREATE UNIQUE INDEX "cb_statements_bank_account_id_file_hash_key" ON "cb_statements"("bank_account_id", "file_hash");

-- CreateIndex
CREATE INDEX "cb_statement_lines_bank_account_id_status_txn_date_idx" ON "cb_statement_lines"("bank_account_id", "status", "txn_date");

-- CreateIndex
CREATE UNIQUE INDEX "cb_statement_lines_statement_id_line_no_key" ON "cb_statement_lines"("statement_id", "line_no");

-- CreateIndex
CREATE INDEX "cb_match_rules_company_id_active_idx" ON "cb_match_rules"("company_id", "active");

-- CreateIndex
CREATE INDEX "cb_matches_bank_account_id_status_idx" ON "cb_matches"("bank_account_id", "status");

-- CreateIndex
CREATE INDEX "cb_match_items_match_id_idx" ON "cb_match_items"("match_id");

-- CreateIndex
CREATE UNIQUE INDEX "cb_bank_entries_match_id_key" ON "cb_bank_entries"("match_id");

-- CreateIndex
CREATE UNIQUE INDEX "cb_bank_entries_journal_id_key" ON "cb_bank_entries"("journal_id");

-- CreateIndex
CREATE INDEX "cb_bank_entries_company_id_status_idx" ON "cb_bank_entries"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "cb_bank_entries_company_id_entry_no_key" ON "cb_bank_entries"("company_id", "entry_no");

-- CreateIndex
CREATE UNIQUE INDEX "cb_transfers_journal_id_key" ON "cb_transfers"("journal_id");

-- CreateIndex
CREATE INDEX "cb_transfers_company_id_status_idx" ON "cb_transfers"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "cb_transfers_company_id_transfer_no_key" ON "cb_transfers"("company_id", "transfer_no");

-- CreateIndex
CREATE UNIQUE INDEX "cb_transfers_company_id_reference_key" ON "cb_transfers"("company_id", "reference");

-- CreateIndex
CREATE INDEX "cb_reconciliations_bank_account_id_as_of_date_idx" ON "cb_reconciliations"("bank_account_id", "as_of_date");

-- CreateIndex
CREATE UNIQUE INDEX "ar_refunds_journal_id_key" ON "ar_refunds"("journal_id");

-- CreateIndex
CREATE INDEX "ar_refunds_remittance_id_idx" ON "ar_refunds"("remittance_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_refunds_company_id_refund_no_key" ON "ar_refunds"("company_id", "refund_no");

-- AddForeignKey
ALTER TABLE "cb_statements" ADD CONSTRAINT "cb_statements_bank_account_id_fkey" FOREIGN KEY ("bank_account_id") REFERENCES "cb_bank_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cb_statement_lines" ADD CONSTRAINT "cb_statement_lines_statement_id_fkey" FOREIGN KEY ("statement_id") REFERENCES "cb_statements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cb_match_items" ADD CONSTRAINT "cb_match_items_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "cb_matches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ───────────── Integrity rules beyond Prisma ─────────────

ALTER TABLE "ar_remittances" ADD CONSTRAINT "ar_remittances_refund_check" CHECK (amount_refunded >= 0 AND amount_allocated + amount_refunded <= amount);
ALTER TABLE "ar_refunds" ADD CONSTRAINT "ar_refunds_amount_check" CHECK (amount > 0);

ALTER TABLE "cb_bank_accounts" ADD CONSTRAINT "cb_bank_accounts_stale_check" CHECK (stale_days > 0);
ALTER TABLE "cb_bank_accounts" ADD CONSTRAINT "cb_bank_accounts_last4_check" CHECK (account_no_last4 IS NULL OR account_no_last4 ~ '^[0-9A-Za-z]{1,4}$');

ALTER TABLE "cb_statements" ADD CONSTRAINT "cb_statements_period_check" CHECK (period_from <= period_to);
ALTER TABLE "cb_statements" ADD CONSTRAINT "cb_statements_balance_check" CHECK (opening_balance + total_in - total_out = closing_balance AND total_in >= 0 AND total_out >= 0);

-- the bank's own transaction id (M-PESA receipt number, MT940 bank reference) is unique per account
CREATE UNIQUE INDEX "cb_statement_lines_bank_txn" ON "cb_statement_lines" (bank_account_id, bank_txn_id) WHERE bank_txn_id IS NOT NULL;

ALTER TABLE "cb_match_rules" ADD CONSTRAINT "cb_match_rules_check" CHECK (
  date_window_days BETWEEN 0 AND 60 AND
  (kind <> 'BANK_CHARGE' OR (keywords IS NOT NULL AND offset_account_id IS NOT NULL AND auto_confirm = false)));

ALTER TABLE "cb_matches" ADD CONSTRAINT "cb_matches_totals_check" CHECK (status IN ('PROPOSED', 'REJECTED') OR kind = 'OPENING' OR statement_total = gl_total);
ALTER TABLE "cb_match_items" ADD CONSTRAINT "cb_match_items_side_check" CHECK ((statement_line_id IS NULL) <> (journal_line_id IS NULL));
ALTER TABLE "cb_match_items" ADD CONSTRAINT "cb_match_items_journal_line_fkey" FOREIGN KEY ("journal_line_id") REFERENCES "journal_lines"("id") ON DELETE RESTRICT;
ALTER TABLE "cb_match_items" ADD CONSTRAINT "cb_match_items_statement_line_fkey" FOREIGN KEY ("statement_line_id") REFERENCES "cb_statement_lines"("id") ON DELETE RESTRICT;
-- an item clears in one live (proposed or confirmed) match at a time
CREATE UNIQUE INDEX "cb_match_items_one_live_statement" ON "cb_match_items" (statement_line_id) WHERE active AND statement_line_id IS NOT NULL;
CREATE UNIQUE INDEX "cb_match_items_one_live_journal" ON "cb_match_items" (journal_line_id) WHERE active AND journal_line_id IS NOT NULL;

ALTER TABLE "cb_bank_entries" ADD CONSTRAINT "cb_bank_entries_amount_check" CHECK (amount <> 0);
ALTER TABLE "cb_transfers" ADD CONSTRAINT "cb_transfers_check" CHECK (amount > 0 AND from_bank_account_id <> to_bank_account_id);

ALTER TABLE "cb_reconciliations" ADD CONSTRAINT "cb_reconciliations_approved_check" CHECK (status <> 'APPROVED' OR difference = 0);
-- one approved reconciliation per account and date, and one awaiting approval per account
CREATE UNIQUE INDEX "cb_reconciliations_one_approved" ON "cb_reconciliations" (bank_account_id, as_of_date) WHERE status = 'APPROVED';
CREATE UNIQUE INDEX "cb_reconciliations_one_open" ON "cb_reconciliations" (bank_account_id) WHERE status = 'SUBMITTED';
