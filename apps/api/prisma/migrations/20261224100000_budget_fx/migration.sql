-- Foreign-currency budget commitments (Increment 15): each commitment keeps the rate it was booked at.
ALTER TABLE "bg_commitments" ADD COLUMN "fx_rate" DECIMAL(20,10), ADD COLUMN "fx_rate_date" DATE;
ALTER TABLE "bg_commitments" ADD CONSTRAINT "bg_commitments_fx_rate_positive" CHECK ("fx_rate" IS NULL OR "fx_rate" > 0);

-- Base-currency commitments convert at 1. Foreign ones are converted by the application at the approved rate for
-- their commit date (on the next change, rate approval or rebuild).
UPDATE "bg_commitments" c SET "fx_rate" = 1
  FROM "companies" co WHERE co.id = c.company_id AND c.currency = co.base_currency;
