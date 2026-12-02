-- Increment 23: treasury and cash (rules table, forecast snapshots, dual release, petty cash, cashier sessions)

-- CreateEnum
CREATE TYPE "PolicyRuleStatus" AS ENUM ('DRAFT', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PettyFloatStatus" AS ENUM ('DRAFT', 'ACTIVE', 'REJECTED', 'CLOSED');

-- CreateEnum
CREATE TYPE "PettyVoucherStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REPLENISHED');

-- CreateEnum
CREATE TYPE "PettyReplenishmentStatus" AS ENUM ('DRAFT', 'POSTED', 'REJECTED');

-- AlterTable
ALTER TABLE "ar_remittances" ADD COLUMN     "cashier_session_ref" TEXT;

-- CreateTable
CREATE TABLE "tr_policy_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "effective_from" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "PolicyRuleStatus" NOT NULL DEFAULT 'DRAFT',
    "proposed_by" UUID NOT NULL,
    "proposed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,

    CONSTRAINT "tr_policy_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tr_forecast_snapshots" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "as_of" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "opening" DECIMAL(20,4) NOT NULL,
    "week1_closing" DECIMAL(20,4) NOT NULL,
    "closing" DECIMAL(20,4) NOT NULL,
    "weeks" JSONB NOT NULL,
    "kind" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tr_forecast_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tr_release_authorisations" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "doc_type" TEXT NOT NULL,
    "doc_id" UUID NOT NULL,
    "authorised_by" UUID NOT NULL,
    "authorised_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "amount_base" DECIMAL(20,4) NOT NULL,
    "threshold" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "tr_release_authorisations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pc_floats" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "custodian_id" UUID NOT NULL,
    "imprest" DECIMAL(20,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "account_id" UUID NOT NULL,
    "bank_mapping_key" TEXT NOT NULL DEFAULT 'BANK:DEFAULT',
    "status" "PettyFloatStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,
    "funding_journal_id" UUID,

    CONSTRAINT "pc_floats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pc_vouchers" (
    "id" UUID NOT NULL,
    "float_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "voucher_no" TEXT NOT NULL,
    "voucher_date" DATE NOT NULL,
    "payee" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "account_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "status" "PettyVoucherStatus" NOT NULL DEFAULT 'PENDING',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_by" UUID,
    "approved_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,
    "replenishment_id" UUID,

    CONSTRAINT "pc_vouchers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pc_replenishments" (
    "id" UUID NOT NULL,
    "float_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "replenishment_no" TEXT NOT NULL,
    "total" DECIMAL(20,4) NOT NULL,
    "status" "PettyReplenishmentStatus" NOT NULL DEFAULT 'DRAFT',
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,
    "journal_id" UUID,

    CONSTRAINT "pc_replenishments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pc_counts" (
    "id" UUID NOT NULL,
    "float_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "counted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "counted_by" UUID NOT NULL,
    "witness_name" TEXT,
    "denominations" JSONB NOT NULL,
    "counted" DECIMAL(20,4) NOT NULL,
    "expected" DECIMAL(20,4) NOT NULL,
    "difference" DECIMAL(20,4) NOT NULL,
    "note" TEXT,

    CONSTRAINT "pc_counts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tr_cashier_sessions" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "facility_id" UUID NOT NULL,
    "source_id" TEXT NOT NULL,
    "cashier_ref" TEXT NOT NULL,
    "cashier_name" TEXT,
    "till_ref" TEXT,
    "business_date" DATE NOT NULL,
    "opened_at" TIMESTAMPTZ(6) NOT NULL,
    "closed_at" TIMESTAMPTZ(6) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_by" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "review_note" TEXT,

    CONSTRAINT "tr_cashier_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tr_cashier_session_tenders" (
    "id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "tender" TEXT NOT NULL,
    "expected" DECIMAL(20,4) NOT NULL,
    "counted" DECIMAL(20,4) NOT NULL,
    "receipts" INTEGER,

    CONSTRAINT "tr_cashier_session_tenders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tr_policy_rules_company_id_key_status_idx" ON "tr_policy_rules"("company_id", "key", "status");

-- CreateIndex
CREATE UNIQUE INDEX "tr_forecast_snapshots_company_id_as_of_key" ON "tr_forecast_snapshots"("company_id", "as_of");

-- CreateIndex
CREATE INDEX "tr_release_authorisations_doc_type_doc_id_idx" ON "tr_release_authorisations"("doc_type", "doc_id");

-- CreateIndex
CREATE UNIQUE INDEX "tr_release_authorisations_doc_type_doc_id_authorised_by_key" ON "tr_release_authorisations"("doc_type", "doc_id", "authorised_by");

-- CreateIndex
CREATE UNIQUE INDEX "pc_floats_company_id_code_key" ON "pc_floats"("company_id", "code");

-- CreateIndex
CREATE INDEX "pc_vouchers_float_id_status_idx" ON "pc_vouchers"("float_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "pc_vouchers_company_id_voucher_no_key" ON "pc_vouchers"("company_id", "voucher_no");

-- CreateIndex
CREATE UNIQUE INDEX "pc_replenishments_company_id_replenishment_no_key" ON "pc_replenishments"("company_id", "replenishment_no");

-- CreateIndex
CREATE INDEX "tr_cashier_sessions_company_id_business_date_idx" ON "tr_cashier_sessions"("company_id", "business_date");

-- CreateIndex
CREATE UNIQUE INDEX "tr_cashier_sessions_company_id_source_id_key" ON "tr_cashier_sessions"("company_id", "source_id");

-- CreateIndex
CREATE UNIQUE INDEX "tr_cashier_session_tenders_session_id_tender_key" ON "tr_cashier_session_tenders"("session_id", "tender");

-- AddForeignKey
ALTER TABLE "pc_vouchers" ADD CONSTRAINT "pc_vouchers_float_id_fkey" FOREIGN KEY ("float_id") REFERENCES "pc_floats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pc_replenishments" ADD CONSTRAINT "pc_replenishments_float_id_fkey" FOREIGN KEY ("float_id") REFERENCES "pc_floats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pc_counts" ADD CONSTRAINT "pc_counts_float_id_fkey" FOREIGN KEY ("float_id") REFERENCES "pc_floats"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tr_cashier_session_tenders" ADD CONSTRAINT "tr_cashier_session_tenders_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "tr_cashier_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written references (Prisma relations are not declared for these).
ALTER TABLE "tr_policy_rules" ADD CONSTRAINT "tr_policy_rules_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "tr_policy_rules" ADD CONSTRAINT "tr_policy_rules_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
ALTER TABLE "tr_policy_rules" ADD CONSTRAINT "tr_policy_rules_proposer_fkey" FOREIGN KEY ("proposed_by") REFERENCES "users"("id");
ALTER TABLE "tr_policy_rules" ADD CONSTRAINT "tr_policy_rules_decider_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id");
ALTER TABLE "tr_forecast_snapshots" ADD CONSTRAINT "tr_forecast_snapshots_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "tr_release_authorisations" ADD CONSTRAINT "tr_release_authorisations_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "tr_release_authorisations" ADD CONSTRAINT "tr_release_authorisations_user_fkey" FOREIGN KEY ("authorised_by") REFERENCES "users"("id");
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_custodian_fkey" FOREIGN KEY ("custodian_id") REFERENCES "users"("id");
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id");
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_funding_journal_fkey" FOREIGN KEY ("funding_journal_id") REFERENCES "journals"("id");
ALTER TABLE "pc_vouchers" ADD CONSTRAINT "pc_vouchers_account_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id");
ALTER TABLE "pc_vouchers" ADD CONSTRAINT "pc_vouchers_replenishment_fkey" FOREIGN KEY ("replenishment_id") REFERENCES "pc_replenishments"("id");
ALTER TABLE "pc_replenishments" ADD CONSTRAINT "pc_replenishments_journal_fkey" FOREIGN KEY ("journal_id") REFERENCES "journals"("id");
ALTER TABLE "tr_cashier_sessions" ADD CONSTRAINT "tr_cashier_sessions_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "tr_cashier_sessions" ADD CONSTRAINT "tr_cashier_sessions_facility_fkey" FOREIGN KEY ("facility_id") REFERENCES "facilities"("id");
CREATE INDEX "ar_remittances_cashier_session_idx" ON "ar_remittances"("company_id", "cashier_session_ref") WHERE "cashier_session_ref" IS NOT NULL;

-- Rules: one person proposes, another decides; values are positive.
ALTER TABLE "tr_policy_rules" ADD CONSTRAINT "tr_policy_rules_sod" CHECK ("decided_by" IS NULL OR "decided_by" <> "proposed_by");
-- Two signatories: each release authorisation is a different person (unique key); amounts are positive.
ALTER TABLE "tr_release_authorisations" ADD CONSTRAINT "tr_release_authorisations_amounts" CHECK ("amount_base" >= 0 AND "threshold" >= 0);
-- Petty cash: imprest and vouchers are positive; approvals by someone other than the maker.
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_imprest_positive" CHECK ("imprest" > 0);
ALTER TABLE "pc_floats" ADD CONSTRAINT "pc_floats_sod" CHECK ("approved_by" IS NULL OR "approved_by" <> "created_by");
ALTER TABLE "pc_vouchers" ADD CONSTRAINT "pc_vouchers_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "pc_replenishments" ADD CONSTRAINT "pc_replenishments_sod" CHECK ("decided_by" IS NULL OR "decided_by" <> "created_by");
ALTER TABLE "tr_cashier_session_tenders" ADD CONSTRAINT "tr_cashier_session_tenders_amounts" CHECK ("expected" >= 0 AND "counted" >= 0);

-- Approved rule versions, forecast snapshots, release authorisations and count sheets are history: never changed.
CREATE OR REPLACE FUNCTION ft_treasury_history_immutable() RETURNS trigger AS $$
BEGIN
  -- Nested so OLD.status is only read on the table that has it.
  IF TG_TABLE_NAME = 'tr_policy_rules' AND TG_OP = 'UPDATE' THEN
    IF OLD.status = 'DRAFT' THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'FT_TREASURY_HISTORY_IMMUTABLE: % cannot be changed or deleted once recorded', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_tr_policy_rules_immutable BEFORE UPDATE OR DELETE ON "tr_policy_rules"
  FOR EACH ROW EXECUTE FUNCTION ft_treasury_history_immutable();
CREATE TRIGGER trg_tr_forecast_snapshots_immutable BEFORE UPDATE OR DELETE ON "tr_forecast_snapshots"
  FOR EACH ROW EXECUTE FUNCTION ft_treasury_history_immutable();
CREATE TRIGGER trg_tr_release_authorisations_immutable BEFORE UPDATE OR DELETE ON "tr_release_authorisations"
  FOR EACH ROW EXECUTE FUNCTION ft_treasury_history_immutable();
CREATE TRIGGER trg_pc_counts_immutable BEFORE UPDATE OR DELETE ON "pc_counts"
  FOR EACH ROW EXECUTE FUNCTION ft_treasury_history_immutable();
