-- The visit a patient payment was taken for, so a payment or deposit settles that visit's invoices and no others.
ALTER TABLE "ar_remittances" ADD COLUMN "encounter_ref" TEXT;
CREATE INDEX "ar_remittances_company_id_encounter_ref_idx" ON "ar_remittances"("company_id", "encounter_ref");
CREATE INDEX "ar_invoices_company_id_encounter_ref_idx" ON "ar_invoices"("company_id", "encounter_ref");

-- Revenue accounts and mappings for the other service types CliniTrack bills, for existing companies. A mapping or an
-- account code already in use is left as it is.
WITH v(code, name, key) AS (VALUES
  ('4030', 'Revenue - Imaging', 'REVENUE:IMAGING'),
  ('4040', 'Revenue - Procedures', 'REVENUE:PROCEDURE'),
  ('4050', 'Revenue - Consumables', 'REVENUE:CONSUMABLE'),
  ('4060', 'Revenue - Ward and Bed', 'REVENUE:BED_DAY'),
  ('4090', 'Revenue - Other Patient Services', 'REVENUE:OTHER'))
INSERT INTO accounts (id, company_id, code, name, type, normal_balance, control_type)
SELECT gen_random_uuid(), c.id, v.code, v.name, 'REVENUE', 'CREDIT', 'NONE'
  FROM companies c CROSS JOIN v
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = v.code)
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = c.id AND m.mapping_key = v.key);

WITH v(code, name, key) AS (VALUES
  ('4030', 'Revenue - Imaging', 'REVENUE:IMAGING'),
  ('4040', 'Revenue - Procedures', 'REVENUE:PROCEDURE'),
  ('4050', 'Revenue - Consumables', 'REVENUE:CONSUMABLE'),
  ('4060', 'Revenue - Ward and Bed', 'REVENUE:BED_DAY'),
  ('4090', 'Revenue - Other Patient Services', 'REVENUE:OTHER'))
INSERT INTO account_mappings (id, company_id, mapping_key, account_id)
SELECT gen_random_uuid(), a.company_id, v.key, a.id
  FROM accounts a JOIN v ON v.code = a.code AND v.name = a.name
 WHERE a.type = 'REVENUE'
   AND NOT EXISTS (SELECT 1 FROM account_mappings m WHERE m.company_id = a.company_id AND m.mapping_key = v.key);
