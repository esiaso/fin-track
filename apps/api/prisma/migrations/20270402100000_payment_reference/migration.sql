-- The payment channel's own reference on receipts (M-PESA code, card authorisation, bank reference), independent of the receipt number.
ALTER TABLE "ar_remittances" ADD COLUMN "payment_reference" TEXT;

-- CreateIndex
CREATE INDEX "ar_remittances_company_id_payment_reference_idx" ON "ar_remittances"("company_id", "payment_reference");
