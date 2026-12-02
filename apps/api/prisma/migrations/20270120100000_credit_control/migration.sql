-- CreateEnum
CREATE TYPE "CreditStatus" AS ENUM ('ACTIVE', 'WATCH', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "CreditReviewStatus" AS ENUM ('DRAFT', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "LetterChannel" AS ENUM ('EMAIL', 'PRINT');

-- CreateEnum
CREATE TYPE "LetterStatus" AS ENUM ('QUEUED', 'SENT', 'FAILED', 'PRINTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentPlanStatus" AS ENUM ('DRAFT', 'ACTIVE', 'COMPLETED', 'BROKEN', 'REJECTED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "WriteOffStatus" ADD VALUE 'FIRST_APPROVED';

-- AlterTable
ALTER TABLE "ar_write_offs" ADD COLUMN     "first_approval_note" TEXT,
ADD COLUMN     "first_approved_at" TIMESTAMPTZ(6),
ADD COLUMN     "first_approved_by" UUID;

-- CreateTable
CREATE TABLE "ar_credit_accounts" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "payer_id" UUID NOT NULL,
    "credit_limit" DECIMAL(20,4),
    "review_date" DATE,
    "assessment" TEXT,
    "approved_review_id" UUID,
    "contact_name" TEXT,
    "contact_email" TEXT,
    "postal_address" TEXT,
    "unbilled_wip" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "unbilled_wip_as_of" TIMESTAMPTZ(6),
    "status" "CreditStatus" NOT NULL DEFAULT 'ACTIVE',
    "status_reason" TEXT NOT NULL DEFAULT 'Not yet evaluated',
    "status_since" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "exposure" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "oldest_days_past_due" INTEGER NOT NULL DEFAULT 0,
    "evaluated_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_credit_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_credit_reviews" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "payer_id" UUID NOT NULL,
    "credit_limit" DECIMAL(20,4) NOT NULL,
    "review_date" DATE NOT NULL,
    "assessment" TEXT NOT NULL,
    "status" "CreditReviewStatus" NOT NULL DEFAULT 'DRAFT',
    "proposed_by" UUID NOT NULL,
    "proposed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,

    CONSTRAINT "ar_credit_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_credit_settings" (
    "company_id" UUID NOT NULL,
    "watch_utilisation_pct" DECIMAL(7,2) NOT NULL,
    "watch_overdue_days" INTEGER NOT NULL,
    "suspend_overdue_days" INTEGER NOT NULL,
    "write_off_second_approval_above" DECIMAL(20,4) NOT NULL,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_credit_settings_pkey" PRIMARY KEY ("company_id")
);

-- CreateTable
CREATE TABLE "ar_dunning_rules" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "step" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "days_overdue" INTEGER NOT NULL,
    "template_code" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_dunning_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_letter_templates" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "current_version" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_letter_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_letter_template_versions" (
    "id" UUID NOT NULL,
    "template_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_letter_template_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_letters" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "letter_no" TEXT NOT NULL,
    "payer_id" UUID NOT NULL,
    "step" INTEGER NOT NULL,
    "rule_code" TEXT NOT NULL,
    "template_version_id" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "total_overdue" DECIMAL(20,4) NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "channel" "LetterChannel" NOT NULL,
    "to_email" TEXT,
    "status" "LetterStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "provider_id" TEXT,
    "sent_at" TIMESTAMPTZ(6),
    "printed_at" TIMESTAMPTZ(6),
    "printed_by" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ar_letters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_letter_items" (
    "id" UUID NOT NULL,
    "letter_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "step" INTEGER NOT NULL,
    "days_past_due" INTEGER NOT NULL,
    "open_amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "ar_letter_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_payment_plans" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "plan_no" TEXT NOT NULL,
    "party" "ArParty" NOT NULL,
    "payer_id" UUID,
    "patient_ref" TEXT,
    "currency" CHAR(3) NOT NULL,
    "total" DECIMAL(20,4) NOT NULL,
    "status" "PaymentPlanStatus" NOT NULL DEFAULT 'DRAFT',
    "note" TEXT,
    "collected" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "short_by" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "proposed_by" UUID NOT NULL,
    "proposed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,
    "evaluated_at" TIMESTAMPTZ(6),

    CONSTRAINT "ar_payment_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ar_payment_plan_instalments" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "due_date" DATE NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,

    CONSTRAINT "ar_payment_plan_instalments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ar_credit_accounts_company_id_payer_id_key" ON "ar_credit_accounts"("company_id", "payer_id");

-- CreateIndex
CREATE INDEX "ar_credit_reviews_company_id_status_idx" ON "ar_credit_reviews"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ar_dunning_rules_company_id_step_key" ON "ar_dunning_rules"("company_id", "step");

-- CreateIndex
CREATE UNIQUE INDEX "ar_dunning_rules_company_id_code_key" ON "ar_dunning_rules"("company_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "ar_letter_templates_company_id_code_key" ON "ar_letter_templates"("company_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "ar_letter_template_versions_template_id_version_key" ON "ar_letter_template_versions"("template_id", "version");

-- CreateIndex
CREATE INDEX "ar_letters_company_id_status_idx" ON "ar_letters"("company_id", "status");

-- CreateIndex
CREATE INDEX "ar_letters_company_id_payer_id_idx" ON "ar_letters"("company_id", "payer_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_letters_company_id_letter_no_key" ON "ar_letters"("company_id", "letter_no");

-- CreateIndex
CREATE INDEX "ar_letter_items_letter_id_idx" ON "ar_letter_items"("letter_id");

-- CreateIndex
CREATE UNIQUE INDEX "ar_letter_items_item_id_step_key" ON "ar_letter_items"("item_id", "step");

-- CreateIndex
CREATE INDEX "ar_payment_plans_company_id_status_idx" ON "ar_payment_plans"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ar_payment_plans_company_id_plan_no_key" ON "ar_payment_plans"("company_id", "plan_no");

-- CreateIndex
CREATE UNIQUE INDEX "ar_payment_plan_instalments_plan_id_seq_key" ON "ar_payment_plan_instalments"("plan_id", "seq");

-- Foreign keys
ALTER TABLE "ar_credit_accounts" ADD CONSTRAINT "ar_credit_accounts_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_credit_accounts" ADD CONSTRAINT "ar_credit_accounts_payer_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id");
ALTER TABLE "ar_credit_accounts" ADD CONSTRAINT "ar_credit_accounts_review_fkey" FOREIGN KEY ("approved_review_id") REFERENCES "ar_credit_reviews"("id");
ALTER TABLE "ar_credit_reviews" ADD CONSTRAINT "ar_credit_reviews_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_credit_reviews" ADD CONSTRAINT "ar_credit_reviews_payer_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id");
ALTER TABLE "ar_credit_reviews" ADD CONSTRAINT "ar_credit_reviews_proposer_fkey" FOREIGN KEY ("proposed_by") REFERENCES "users"("id");
ALTER TABLE "ar_credit_reviews" ADD CONSTRAINT "ar_credit_reviews_decider_fkey" FOREIGN KEY ("decided_by") REFERENCES "users"("id");
ALTER TABLE "ar_credit_settings" ADD CONSTRAINT "ar_credit_settings_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_dunning_rules" ADD CONSTRAINT "ar_dunning_rules_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_letter_templates" ADD CONSTRAINT "ar_letter_templates_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_letter_template_versions" ADD CONSTRAINT "ar_letter_template_versions_template_fkey" FOREIGN KEY ("template_id") REFERENCES "ar_letter_templates"("id");
ALTER TABLE "ar_letters" ADD CONSTRAINT "ar_letters_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_letters" ADD CONSTRAINT "ar_letters_payer_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id");
ALTER TABLE "ar_letters" ADD CONSTRAINT "ar_letters_template_version_fkey" FOREIGN KEY ("template_version_id") REFERENCES "ar_letter_template_versions"("id");
ALTER TABLE "ar_letter_items" ADD CONSTRAINT "ar_letter_items_letter_fkey" FOREIGN KEY ("letter_id") REFERENCES "ar_letters"("id");
ALTER TABLE "ar_letter_items" ADD CONSTRAINT "ar_letter_items_item_fkey" FOREIGN KEY ("item_id") REFERENCES "ar_items"("id");
ALTER TABLE "ar_payment_plans" ADD CONSTRAINT "ar_payment_plans_company_fkey" FOREIGN KEY ("company_id") REFERENCES "companies"("id");
ALTER TABLE "ar_payment_plans" ADD CONSTRAINT "ar_payment_plans_payer_fkey" FOREIGN KEY ("payer_id") REFERENCES "ar_payers"("id");
ALTER TABLE "ar_payment_plan_instalments" ADD CONSTRAINT "ar_payment_plan_instalments_plan_fkey" FOREIGN KEY ("plan_id") REFERENCES "ar_payment_plans"("id");

-- Checks: maker-checker, sensible values
ALTER TABLE "ar_credit_reviews" ADD CONSTRAINT "ar_credit_reviews_sod" CHECK ("decided_by" IS NULL OR "decided_by" <> "proposed_by");
ALTER TABLE "ar_credit_reviews" ADD CONSTRAINT "ar_credit_reviews_limit_check" CHECK ("credit_limit" >= 0);
ALTER TABLE "ar_payment_plans" ADD CONSTRAINT "ar_payment_plans_sod" CHECK ("decided_by" IS NULL OR "decided_by" <> "proposed_by");
ALTER TABLE "ar_payment_plans" ADD CONSTRAINT "ar_payment_plans_debtor_check" CHECK (("party" = 'PAYER' AND "payer_id" IS NOT NULL) OR ("party" = 'PATIENT' AND "patient_ref" IS NOT NULL));
ALTER TABLE "ar_payment_plan_instalments" ADD CONSTRAINT "ar_payment_plan_instalments_amount_check" CHECK ("amount" > 0);
ALTER TABLE "ar_write_offs" ADD CONSTRAINT "ar_write_offs_second_approver_check" CHECK ("first_approved_by" IS NULL OR ("first_approved_by" <> "requested_by" AND ("decided_by" IS NULL OR "status" <> 'POSTED' OR "decided_by" <> "first_approved_by")));
ALTER TABLE "ar_credit_settings" ADD CONSTRAINT "ar_credit_settings_check" CHECK ("watch_utilisation_pct" > 0 AND "watch_utilisation_pct" <= 100 AND "watch_overdue_days" >= 0 AND "suspend_overdue_days" >= "watch_overdue_days" AND "write_off_second_approval_above" >= 0);
ALTER TABLE "ar_dunning_rules" ADD CONSTRAINT "ar_dunning_rules_days_check" CHECK ("days_overdue" >= 0 AND "step" > 0);

-- Letter wording history and letter item records never change
CREATE OR REPLACE FUNCTION ft_ar_letter_history_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'FT_LETTER_HISTORY_IMMUTABLE: letter wording versions and letter items cannot be changed or deleted';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ar_letter_template_versions_immutable BEFORE UPDATE OR DELETE ON "ar_letter_template_versions"
  FOR EACH ROW EXECUTE FUNCTION ft_ar_letter_history_immutable();
CREATE TRIGGER trg_ar_letter_items_immutable BEFORE UPDATE OR DELETE ON "ar_letter_items"
  FOR EACH ROW EXECUTE FUNCTION ft_ar_letter_history_immutable();
