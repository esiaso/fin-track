-- CreateEnum
CREATE TYPE "PayerImportKind" AS ENUM ('REMITTANCE', 'CLAIM_STATUS');

-- CreateEnum
CREATE TYPE "PayerImportStatus" AS ENUM ('DRAFT', 'APPLIED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PayerImportCheck" AS ENUM ('OK', 'WARNING', 'ERROR');

-- CreateEnum
CREATE TYPE "PayerImportOutcome" AS ENUM ('APPLIED', 'PARTLY_APPLIED', 'UNAPPLIED', 'SKIPPED');

-- CreateTable
CREATE TABLE "ar_payer_imports" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "import_no" TEXT NOT NULL,
    "kind" "PayerImportKind" NOT NULL,
    "payer_id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "file_sha256" CHAR(64) NOT NULL,
    "status" "PayerImportStatus" NOT NULL DEFAULT 'DRAFT',
    "bank_mapping_key" TEXT,
    "header_row" INTEGER NOT NULL,
    "mapping" JSONB NOT NULL,
    "ignored" JSONB NOT NULL,
    "row_count" INTEGER NOT NULL,
    "error_count" INTEGER NOT NULL,
    "warning_count" INTEGER NOT NULL,
    "total_paid" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "result" JSONB,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "reject_reason" TEXT,

    CONSTRAINT "ar_payer_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_payer_import_lines" (
    "id" UUID NOT NULL,
    "import_id" UUID NOT NULL,
    "row_no" INTEGER NOT NULL,
    "payment_reference" TEXT,
    "payment_date" DATE,
    "currency" CHAR(3),
    "invoice_number" TEXT,
    "claim_number" TEXT,
    "line_id" TEXT,
    "payer_status" "ClaimStatus",
    "status_date" DATE,
    "claimed_amount" DECIMAL(20,4),
    "approved_amount" DECIMAL(20,4),
    "rejected_amount" DECIMAL(20,4),
    "paid_amount" DECIMAL(20,4),
    "reason_code" TEXT,
    "reason" TEXT,
    "payer_reference" TEXT,
    "check" "PayerImportCheck" NOT NULL,
    "message" TEXT,
    "invoice_id" UUID,
    "claim_id" UUID,
    "expected_applied" DECIMAL(20,4),
    "outcome" "PayerImportOutcome",
    "outcome_note" TEXT,
    "remittance_id" UUID,
    "applied_amount" DECIMAL(20,4),

    CONSTRAINT "ar_payer_import_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ar_payer_imports_company_id_kind_status_idx" ON "ar_payer_imports"("company_id", "kind", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ar_payer_imports_company_id_import_no_key" ON "ar_payer_imports"("company_id", "import_no");

-- CreateIndex
CREATE UNIQUE INDEX "ar_payer_import_lines_import_id_row_no_key" ON "ar_payer_import_lines"("import_id", "row_no");

-- AddForeignKey
ALTER TABLE "ar_payer_imports" ADD CONSTRAINT "ar_payer_imports_payer_id_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ar_payer_import_lines" ADD CONSTRAINT "ar_payer_import_lines_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "ar_payer_imports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written: company FKs, one live copy of a file, maker-checker, amounts never negative.
ALTER TABLE "ar_payer_imports" ADD CONSTRAINT "ar_payer_imports_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
CREATE UNIQUE INDEX "ar_payer_imports_live_file_key" ON "ar_payer_imports"("company_id", "kind", "file_sha256") WHERE "status" IN ('DRAFT', 'APPLIED');
ALTER TABLE "ar_payer_imports" ADD CONSTRAINT "ar_payer_imports_checker_ck" CHECK ("decided_by" IS NULL OR "status" = 'CANCELLED' OR "decided_by" <> "created_by");
ALTER TABLE "ar_payer_imports" ADD CONSTRAINT "ar_payer_imports_counts_ck" CHECK ("row_count" > 0 AND "error_count" >= 0 AND "warning_count" >= 0 AND "total_paid" >= 0);
ALTER TABLE "ar_payer_imports" ADD CONSTRAINT "ar_payer_imports_applied_ck" CHECK ("status" <> 'APPLIED' OR ("error_count" = 0 AND "decided_by" IS NOT NULL));
ALTER TABLE "ar_payer_import_lines" ADD CONSTRAINT "ar_payer_import_lines_amounts_ck" CHECK (
  coalesce("claimed_amount", 0) >= 0 AND coalesce("approved_amount", 0) >= 0 AND coalesce("rejected_amount", 0) >= 0
  AND coalesce("paid_amount", 0) >= 0 AND coalesce("applied_amount", 0) >= 0 AND coalesce("applied_amount", 0) <= coalesce("paid_amount", 0));
CREATE INDEX "ar_payer_import_lines_claim_idx" ON "ar_payer_import_lines"("claim_id");
