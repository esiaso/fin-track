-- CreateEnum
CREATE TYPE "RetentionReleaseStatus" AS ENUM ('REQUESTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "GoodsReturnStatus" AS ENUM ('NOT_INVOICED', 'AWAITING_CREDIT', 'CREDITED', 'CLOSED');

-- AlterEnum
ALTER TYPE "ApDocKind" ADD VALUE 'PREPAYMENT';

-- AlterEnum
ALTER TYPE "AllocationSource" ADD VALUE 'PREPAYMENT';

-- AlterTable
ALTER TABLE "ap_invoices" ADD COLUMN     "prepared_by" UUID,
ADD COLUMN     "prepayment_applied" DECIMAL(20,4) NOT NULL DEFAULT 0,
ADD COLUMN     "purpose" TEXT,
ADD COLUMN     "retention_released" DECIMAL(20,4) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "ap_retention_releases" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount" DECIMAL(20,4) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RetentionReleaseStatus" NOT NULL DEFAULT 'REQUESTED',
    "requested_by" UUID NOT NULL,
    "requested_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMPTZ(6),
    "decision_note" TEXT,

    CONSTRAINT "ap_retention_releases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "goods_returns" (
    "id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "po_id" UUID NOT NULL,
    "return_number" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "return_date" DATE NOT NULL,
    "reason" TEXT,
    "status" "GoodsReturnStatus" NOT NULL,
    "credit_expected" DECIMAL(20,4) NOT NULL DEFAULT 0,
    "held_invoice_ids" UUID[] DEFAULT ARRAY[]::UUID[],
    "credit_note_id" UUID,
    "closed_by" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "close_note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "goods_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "goods_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "po_line_id" UUID NOT NULL,
    "qty_returned" DECIMAL(20,4) NOT NULL,
    "qty_invoiced" DECIMAL(20,4) NOT NULL DEFAULT 0,

    CONSTRAINT "goods_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ap_retention_releases_company_id_status_idx" ON "ap_retention_releases"("company_id", "status");

-- CreateIndex
CREATE INDEX "ap_retention_releases_invoice_id_idx" ON "ap_retention_releases"("invoice_id");

-- CreateIndex
CREATE INDEX "goods_returns_company_id_status_idx" ON "goods_returns"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "goods_returns_company_id_source_id_key" ON "goods_returns"("company_id", "source_id");

-- AddForeignKey
ALTER TABLE "ap_retention_releases" ADD CONSTRAINT "ap_retention_releases_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "ap_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "goods_returns" ADD CONSTRAINT "goods_returns_po_id_fkey" FOREIGN KEY ("po_id") REFERENCES "purchase_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "goods_return_lines" ADD CONSTRAINT "goods_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "goods_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "goods_return_lines" ADD CONSTRAINT "goods_return_lines_po_line_id_fkey" FOREIGN KEY ("po_line_id") REFERENCES "purchase_order_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Increment 17 guards
ALTER TABLE "ap_invoices"
  ADD CONSTRAINT ap_invoices_retention_released_bounds CHECK (retention_released >= 0 AND retention_released <= retention_amount),
  ADD CONSTRAINT ap_invoices_prepayment_applied_bounds CHECK (prepayment_applied >= 0 AND prepayment_applied <= amount_settled);
ALTER TABLE "ap_retention_releases" ADD CONSTRAINT ap_retention_releases_amount_positive CHECK (amount > 0);
ALTER TABLE "goods_return_lines"
  ADD CONSTRAINT goods_return_lines_qty CHECK (qty_returned > 0 AND qty_invoiced >= 0 AND qty_invoiced <= qty_returned);
ALTER TABLE "goods_returns" ALTER COLUMN "held_invoice_ids" SET NOT NULL;

-- Supplier advances (prepayments paid to suppliers): account 1510 and mapping SUPPLIER_ADVANCES for existing companies.
INSERT INTO accounts (id, company_id, code, name, type, normal_balance, control_type)
SELECT gen_random_uuid(), c.id, '1510', 'Supplier Advances', 'ASSET', 'DEBIT', 'NONE'
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '1510')
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = c.id AND m.mapping_key = 'SUPPLIER_ADVANCES');
INSERT INTO account_mappings (id, company_id, mapping_key, account_id)
SELECT gen_random_uuid(), a.company_id, 'SUPPLIER_ADVANCES', a.id
  FROM accounts a
 WHERE a.code = '1510' AND a.name = 'Supplier Advances'
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = a.company_id AND m.mapping_key = 'SUPPLIER_ADVANCES');
