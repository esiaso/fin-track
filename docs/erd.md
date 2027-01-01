# Entity-relationship model

Source of truth: `apps/api/prisma/schema.prisma`. Later increments add sub-ledger entities that link to `journals`.

```mermaid
erDiagram
  companies ||--o{ facilities : has
  facilities ||--o{ departments : has
  companies ||--o{ accounts : "chart of accounts"
  accounts ||--o{ accounts : parent
  companies ||--o{ account_mappings : "posting rules"
  account_mappings }o--|| accounts : maps_to
  companies ||--o{ fiscal_periods : has
  companies ||--o{ journals : owns
  fiscal_periods ||--o{ journals : contains
  journals ||--|{ journal_lines : has
  journal_lines }o--|| accounts : posts_to
  journals |o--o| journals : reverses
  inbox_events ||--o{ journals : "source_event_id"
  inbox_events ||--o{ posting_traces : produces
  inbox_events ||--o{ source_entity_versions : "marks processed"
  companies ||--o{ document_sequences : numbering
  users ||--o{ role_assignments : granted
  outbox_events
  audit_log
  approval_limits

  journals {
    uuid id PK
    uuid company_id FK
    string journal_no "unique per company, set at posting"
    date journal_date
    enum status "DRAFT|VALIDATED|APPROVED|POSTED|REVERSED"
    enum source "MANUAL|CLINITRACK|SUPPLYTRACK|PEOPLETRACK|FINTRACK"
    string source_entity_type
    string source_entity_id
    int source_version
    string idempotency_key "unique per company"
    uuid reversal_of_id "unique"
    string content_hash "sha256 at posting"
  }
  journal_lines {
    uuid id PK
    uuid account_id FK
    char3 currency
    numeric debit "20,4"
    numeric credit "20,4"
    numeric fx_rate "20,10"
    numeric base_debit
    numeric base_credit
    jsonb dimensions "payer, supplier, doctor, vote head, source line"
  }
  inbox_events {
    uuid id PK
    string source_system "unique with event_id"
    string event_id
    string source_entity_type
    string source_entity_id
    int source_version
    string payload_hash
    enum status "RECEIVED|PROCESSING|PROCESSED|IGNORED_DUPLICATE|FAILED|DEAD_LETTER"
  }
  audit_log {
    bigint seq PK
    string prev_hash
    string hash "sha256(prev_hash + row)"
  }
```

Key uniqueness rules: `journals(company_id, idempotency_key)`, `journals(company_id, journal_no)`, `inbox_events(source_system, event_id)`,
`source_entity_versions(source_system, source_entity_type, source_entity_id, source_version)`, `accounts(company_id, code)`,
`fiscal_periods(company_id, code)`.

## Receivables, claims & collections (Increment 3)

```mermaid
erDiagram
  ar_payers ||--o{ ar_invoices : "billed to"
  ar_invoices ||--|{ ar_invoice_lines : has
  ar_invoice_lines ||--|{ ar_items : "split by party"
  ar_items ||--o{ ar_items : "transferred to patient"
  ar_invoices ||--o{ ar_claims : claimed
  ar_claims ||--|{ ar_claim_lines : has
  ar_claim_lines }o--|| ar_items : "claims payer share"
  ar_remittances ||--o{ ar_remittance_lines : "advice"
  ar_remittances ||--o{ ar_allocations : "applies cash"
  ar_allocations }o--|| ar_items : settles
  ar_invoices ||--o{ ar_credit_notes : credited
  ar_credit_notes ||--|{ ar_credit_note_lines : has
  ar_credit_note_lines }o--|| ar_items : reduces
  ar_items ||--o{ ar_write_offs : "written off"
  ar_invoices ||--o{ ar_disputes : disputed
  ar_items {
    uuid id PK
    enum party "PAYER|PATIENT"
    enum debtor_type "SHA|PRIVATE_INSURER|CORPORATE|GOVERNMENT|DONOR|STAFF|PATIENT"
    uuid payer_id "set when party = PAYER"
    string patient_ref "pseudonymous, set when party = PATIENT"
    numeric amount
    numeric amount_settled
    numeric amount_credited
    numeric amount_written_off
    numeric amount_transferred "CHECK sum of reductions <= amount"
    enum control_state "NONE|DISPUTED|ON_HOLD"
    date due_date
  }
  ar_claims {
    string claim_number "unique per company"
    enum status "SUBMITTED ... CLOSED (payer decision only)"
    numeric claimed_amount
    numeric approved_amount
    numeric rejected_amount
  }
  ar_remittances {
    enum party "PAYER|PATIENT"
    string reference "unique per company + party"
    numeric amount
    numeric amount_allocated "CHECK <= amount"
    uuid journal_id "DR bank / CR unapplied"
  }
  ar_allocations {
    uuid item_id FK
    numeric amount "CHECK > 0"
    uuid journal_id "DR unapplied / CR debtors"
    timestamptz reversed_at
  }
```

Also: `ar_promises` (promise to pay, KEPT/BROKEN), `ar_collection_activities` (contact log), `ar_provision_rates` (ECL matrix), `ar_provision_runs` (snapshot + movement journal).

## Payroll liabilities (Increment 4)

```mermaid
erDiagram
  pr_batches ||--o{ pr_batch_components : "component totals"
  pr_batches ||--o{ pr_lines : "net pay per employee"
  pr_batches ||--o{ pr_liabilities : "owed per creditor"
  pr_creditors ||--o{ pr_liabilities : "owed to"
  pr_creditors ||--o{ pr_remittances : "paid by"
  pr_liabilities ||--o{ pr_liability_allocations : "settled by"
  pr_remittances ||--o{ pr_liability_allocations : "allocates"
  pr_pay_runs ||--o{ pr_pay_run_items : "pays"
  pr_lines ||--o{ pr_pay_run_items : "paid on"
  pr_pay_runs ||--o{ pr_pay_run_results : "result files"
  pr_payees }o..o{ pr_lines : "employee_ref (encrypted destination)"

  pr_batches {
    string batch_ref "PeopleTrack batch id (source_entity_id)"
    int source_version
    enum batch_type "REGULAR|SUPPLEMENTARY|ADJUSTMENT"
    string period_code "YYYY-MM"
    string content_hash "SHA-256 of canonical employee lines"
    enum status "VALIDATED POSTED PARTIALLY_SETTLED SETTLED SUPERSEDED REVERSED"
    uuid journal_id
  }
  pr_lines {
    string employee_ref "pseudonymous"
    decimal net_pay
    decimal paid_amount
    enum status "UNPAID PARTIALLY_PAID PAID NOT_PAYABLE"
  }
  pr_liabilities {
    decimal employee_amount
    decimal employer_amount
    decimal amount "negative for adjustments"
    decimal settled
    date due_date
  }
  pr_payees {
    string employee_ref
    enum method "BANK_TRANSFER|MPESA"
    string account_cipher "AES-256-GCM"
    string account_last4
  }
  pr_remittances {
    string reference "e.g. KRA PRN"
    decimal amount
    enum status "DRAFT APPROVED PAID FAILED CANCELLED"
  }
```

## Doctors' professional fees (Increment 5)

```mermaid
erDiagram
  dr_doctors ||--o{ dr_contracts : "effective-dated"
  dr_contracts ||--o{ dr_contract_rates : "fee schedule"
  dr_doctors ||--o{ dr_fee_lines : "earns on"
  ar_invoice_lines ||--|| dr_fee_lines : "doctor_ref line"
  dr_doctors ||--o{ dr_advances : "advances / guarantee top-ups"
  dr_advances ||--o{ dr_advance_allocations : "allocated to"
  dr_fee_lines ||--o{ dr_advance_allocations : "recovers"
  dr_fee_lines ||--o{ dr_fund_movements : "accrual / recovery"
  dr_fee_syncs ||--o{ dr_fund_movements : "posted by"
  dr_settlement_runs ||--o{ dr_settlement_lines : "pays"

  dr_contracts {
    enum model "RETENTION_ADVANCE FULL_COLLECTED REVENUE_SHARE GUARANTEED_MINIMUM HYBRID_ADVANCE"
    date effective_from
    date effective_to
    decimal share_pct
    decimal advance_pct
    enum guarantee_unit "SESSION|PROCEDURE"
    decimal guarantee_rate
    enum status "DRAFT APPROVED CANCELLED"
  }
  dr_fee_lines {
    uuid ar_line_id "unique"
    decimal billed "line - credit notes"
    decimal collected "sum of matched settlements"
    decimal accrued "share x collected (posted)"
    decimal advance_allocated
    decimal recovered
    decimal recovery_base "accrued at last allocation"
    enum status "OPEN CLOSED REVERSED UNCONTRACTED"
  }
  dr_fund_movements {
    enum kind "ACCRUAL RECOVERY TOP_UP DISBURSEMENT"
    decimal amount "signed effect on fund (2200)"
    uuid journal_id
  }
  dr_settlement_lines {
    decimal balance
    decimal top_up
    decimal top_up_recoverable
    decimal gross
    decimal withholding
    decimal net
    enum status "PENDING PAID FAILED"
  }
```

## Budgets & vote heads (Increment 6)

```mermaid
erDiagram
  bg_vote_heads ||--o{ bg_vote_head_accounts : "consumes via GL account"
  accounts ||--o{ bg_vote_head_accounts : "mapped (per facility or default)"
  bg_budgets ||--o{ bg_budget_lines : "appropriation"
  bg_vote_heads ||--o{ bg_budget_lines : ""
  bg_budgets ||--o{ bg_revisions : "supplementary / virement / reduction"
  bg_revisions ||--o{ bg_revision_lines : "signed change"
  bg_vote_heads ||--o{ bg_commitments : "encumbered by"
  purchase_order_lines ||--o| bg_commitments : "PO_LINE"
  bg_commitments ||--o{ bg_commitment_entries : "COMMIT AMEND RELIEVE RELEASE CONVERT"
  bg_vote_heads ||--o{ bg_allocation_rules : "earmarked by"
  bg_allocation_runs ||--o{ bg_allocation_sources : "verified receipts"
  ar_allocations ||--o{ bg_allocation_sources : "RECEIPT / CLAWBACK"
  bg_allocation_runs ||--o{ bg_allocation_lines : "per vote head and slice"

  bg_commitments {
    enum source "REQUISITION PO_LINE"
    decimal amount "net of VAT"
    decimal relieved
    decimal released
    decimal received_not_invoiced
    enum status "OPEN CLOSED CONVERTED CANCELLED"
    string exception "OVER_BUDGET UNMAPPED NO_BUDGET FOREIGN_CURRENCY"
  }
  bg_budget_lines {
    decimal original
    decimal revised "approved revisions"
  }
  bg_allocation_rules {
    enum method "PERCENTAGE FIXED PRIORITY"
    decimal pct
    decimal cap_amount
    uuid payer_id "restricted"
    string service_line "restricted"
  }
  bg_allocation_lines {
    enum method "PERCENTAGE FIXED PRIORITY MANUAL CLAWBACK"
    decimal amount "signed, memo only"
  }
```

## Cash, bank & reconciliation (Increment 7)

```mermaid
erDiagram
  accounts ||--o| cb_bank_accounts : "GL account of control type BANK"
  cb_bank_accounts ||--o{ cb_statements : "imported"
  cb_statements ||--o{ cb_statement_lines : ""
  cb_bank_accounts ||--o{ cb_match_rules : "optional scope"
  cb_matches ||--o{ cb_match_items : "statement and GL sides"
  cb_statement_lines ||--o{ cb_match_items : "STATEMENT"
  journal_lines ||--o{ cb_match_items : "GL"
  cb_bank_entries ||--o| cb_matches : "BANK_ENTRY match"
  cb_bank_accounts ||--o{ cb_transfers : "from / to"
  cb_bank_accounts ||--o{ cb_reconciliations : "signed off"
  cb_statements ||--o{ cb_reconciliations : "as of its end date"
  ar_remittances ||--o{ ar_refunds : "unapplied cash refunded"

  cb_statements {
    string statement_ref
    string file_hash "unique per account"
    date period_from
    date period_to
    decimal opening_balance
    decimal closing_balance
    decimal continuity_diff "gap to previous closing"
  }
  cb_matches {
    enum kind "AUTO MANUAL BANK_ENTRY OPENING"
    enum status "PROPOSED CONFIRMED REJECTED UNMATCHED"
    decimal statement_total
    decimal gl_total
    date cleared_on
  }
  cb_reconciliations {
    date as_of_date
    decimal statement_balance
    decimal gl_balance
    decimal difference "must be 0 to approve"
    enum status "SUBMITTED APPROVED REJECTED (also when superseded)"
    json snapshot
  }
  ar_refunds {
    decimal amount
    enum status "DRAFT APPROVED PAID FAILED (incl. returned) REJECTED"
    string bank_reference
  }
```

## KPIs, reporting packs & cash forecast (Increment 8)

```mermaid
erDiagram
  users ||--o{ kpi_assignments : "officer portfolio"
  ar_payers ||--o{ kpi_assignments : "optional scope"
  kpi_target_sets ||--o{ kpi_targets : "one per KPI"
  kpi_target_sets ||--o{ kpi_scorecards : "scored against"
  kpi_scorecards ||--o{ kpi_score_lines : ""
  kpi_scorecards ||--o{ kpi_appeals : ""
  kpi_score_lines ||--o{ kpi_appeals : "one open per line"
  report_schedules ||--o{ report_runs : "once per slot"
  ar_claims }o--|| users : "submitted_by"

  kpi_assignments {
    enum role "DEBT_OFFICER CLAIMS_OFFICER"
    uuid payer_id "exactly one of payer,"
    string debtor_type "debtor type"
    bool patients "or patients"
    date effective_from
    date effective_to
  }
  kpi_target_sets {
    enum role "4 KPI roles"
    uuid facility_id "null = all"
    date period_from
    date period_to
    enum status "DRAFT APPROVED REJECTED SUPERSEDED"
    bool from_defaults
  }
  kpi_targets {
    string kpi_code
    decimal target
    int weight "totals 100"
    int cap "100-200"
  }
  kpi_scorecards {
    uuid subject_user_id "null = team"
    enum status "DRAFT PUBLISHED SUPERSEDED"
    decimal total_score
    string rating
    date appeal_until
  }
  kpi_score_lines {
    decimal numerator
    decimal denominator
    decimal actual
    decimal score "0..cap"
    int excluded "payer-delay items"
    json evidence
    bool adjusted
  }
  kpi_appeals {
    enum status "OPEN ACCEPTED REJECTED"
    decimal before_actual
    decimal after_actual
  }
  report_schedules {
    enum frequency "DAILY WEEKLY MONTHLY"
    string time_of_day
    string timezone
    timestamptz next_run_at
    uuid[] recipients
  }
  report_runs {
    enum status "QUEUED RUNNING DONE FAILED"
    string format "PDF XLSX"
    date as_of
    string sha256
  }
  cb_forecast_items {
    date expected_on
    enum direction "IN OUT"
    decimal amount
    bool active
  }
```

## Data protection (Increment 9)

```mermaid
erDiagram
  dp_retention_policies ||--o{ dp_retention_runs : "applied by"
  dp_legal_holds }o--o| companies : "optional scope"
  access_log }o--|| users : "actor"
  dp_requests }o--|| companies : ""
  inbox_events {
    jsonb payload "payee numbers sealed (pii:v1...)"
    timestamptz redacted_at "personal fields removed"
  }
  report_runs {
    timestamptz purged_at "file removed, sha256 kept"
  }
  dp_retention_policies {
    string record_class PK "INBOX_PERSONAL_FIELDS REPORT_FILES ACCESS_LOG FINANCIAL_RECORDS"
    int retain_days "class minimum enforced"
    bool active
  }
  dp_legal_holds {
    string record_class "null = all"
    uuid company_id "null = all"
    uuid placed_by
    uuid released_by "must differ from placed_by"
  }
  dp_retention_runs {
    bool dry_run
    jsonb results "per class: eligible, affected, held"
  }
  access_log {
    bigint seq PK
    timestamptz occurred_at "set by the database"
    enum action "VIEW EXPORT DECRYPT"
    enum subject_type "PATIENT EMPLOYEE DOCTOR"
    string subject_ref
    string resource
    int record_count
  }
  dp_requests {
    enum kind "ACCESS RECTIFICATION ERASURE OBJECTION"
    date received_on
    date due_on
    enum status "OPEN FULFILLED REJECTED"
    string response_note "required to close"
    timestamptz exported_at
  }
```

## Multi-currency and FX (Increment 12)

```mermaid
erDiagram
  companies ||--o{ fx_rates : "rate register"
  companies ||--o{ fx_revaluations : ""
  fx_revaluations ||--|{ fx_revaluation_lines : "per account and currency"
  fx_revaluations |o--o| journals : "journal_id (as at)"
  fx_revaluations |o--o| journals : "reversal_journal_id (next day)"
  fx_revaluation_lines }o--|| accounts : ""
  fx_rates {
    string currency "upper case, not the base currency"
    date rate_date
    decimal rate "KES per 1 unit, > 0"
    string source "MANUAL IMPORT"
    string status "DRAFT APPROVED SUPERSEDED REJECTED; one APPROVED per day"
  }
  fx_revaluations {
    string revaluation_no "FXR-"
    date as_of_date "one live (DRAFT or POSTED) per date"
    date reversal_date "> as_of_date"
    decimal net_difference
  }
  fx_revaluation_lines {
    decimal foreign_balance
    decimal book_base
    decimal rate
    decimal revalued_base
    decimal difference
  }
  journal_lines {
    decimal base_debit "exchange-difference line: debit = credit = 0, one-sided base"
  }
```

Documents keep the rate they were booked at in `fx_rate` (`ar_invoices`, `ar_items`, `ap_invoices`, `ar_remittances`). `cb_transfers.to_amount` holds the amount received on a cross-currency transfer.

## Single sign-on (Increment 13)

```mermaid
erDiagram
  users ||--o{ auth_sessions : "signs in"
  users {
    string email UK
    string external_subject UK "SynergyOne sub, linked at first sign-in"
    string username UK "optional, lower case"
    string password_hash "scrypt; null: no password"
    timestamptz password_set_at
    timestamptz password_expires_at "temporary passwords only"
    int failed_sign_ins
    timestamptz locked_until
    timestamptz last_sign_in_at
    bool active "false ends every session"
  }
  auth_sessions {
    uuid id PK "sid claim of the FinTrack token"
    timestamptz expires_at "> created_at"
    timestamptz revoked_at "with revoked_reason"
    enum method "SSO, PASSWORD"
    string address_hash "sha256 of client address"
    string user_agent
  }
```


## Users and access (Increment 14)

```mermaid
erDiagram
  users ||--o{ access_requests : "access changes for"
  access_requests ||--o{ role_assignments : "granted by"
  users {
    timestamptz disabled_at "with disabled_reason"
  }
  access_requests {
    uuid id PK
    enum kind "GRANT, REVOKE, ENABLE, PASSWORD"
    string role "null for ENABLE and PASSWORD"
    uuid company_id "null: every company"
    uuid facility_id "null: every facility"
    text justification
    jsonb conflicts "role conflicts found when asked"
    enum status "PENDING, APPROVED, REJECTED, CANCELLED"
    uuid requested_by "never the user"
    uuid decided_by "never the requester or the user"
  }
  role_assignments {
    timestamptz granted_at
    uuid access_request_id FK
  }
```

Checks in the database: the requester is never the user, the decider is neither, a request is decided exactly when it is not pending, and only one request per user, kind, role and scope can be pending (`access_requests_one_pending`).

## Foreign-currency budget commitments (Increment 16)

`bg_commitments.fx_rate` (with `fx_rate_date`) is the booking rate to the base currency: 1 for base-currency commitments, the approved rate for the commit date otherwise, null while there is none. Budget figures use `ROUND((amount - relieved - released) * fx_rate, 4)` and leave out rows whose rate is null.

## Supplier prepayments, retention release and purchase returns (Increment 17)

A prepayment is an `ap_invoices` row with `kind = PREPAYMENT` (source system FINTRACK, number `ADV-nnnnnn`, `purpose`, `prepared_by`), so payment runs, ageing and statements treat it like an invoice. `prepayment_applied` (never above `amount_settled`) is what has been applied to invoices; each application is an `ap_allocations` row with `source_type = PREPAYMENT` and `source_id` = the prepayment, and its own journal (DR 2000 / CR 1510, mapping `SUPPLIER_ADVANCES`).

`ap_invoices.retention_released` (never above `retention_amount`) is raised by approved `ap_retention_releases` (REQUESTED → APPROVED | REJECTED, requester ≠ decider). Payable now = total − settled − (retention − released) − scheduled.

`goods_returns` (NOT_INVOICED | AWAITING_CREDIT | CREDITED | CLOSED) with `goods_return_lines` (`qty_returned`, and `qty_invoiced`, the part that had been invoiced) reduce `purchase_order_lines.qty_received`. `held_invoice_ids` are the invoices the return put on hold; `credit_note_id` the credit note that cleared it. Budget goods-received figures net returned quantities.

```mermaid
erDiagram
  purchase_orders ||--o{ goods_returns : "returned against"
  goods_returns ||--|{ goods_return_lines : has
  purchase_order_lines ||--o{ goods_return_lines : "returned from"
  ap_invoices ||--o{ ap_retention_releases : "retention released by"
  ap_invoices ||--o{ ap_allocations : "settled by (payment, credit note, prepayment)"
```

## Month-end close (Increment 18)

The close checklist is computed, not stored. `period_close_signoffs` keeps the Finance Controller's acceptances: one live row per period and item (`item_code`), with the `reason`, a human `summary` and a `fingerprint` of what the check measured when it was signed; the sign-off only counts while the check still measures the same thing. Withdrawn or superseded rows keep `revoked_by` and `revoked_at`.

`accrual_runs` (DRAFT → POSTED | REJECTED | CANCELLED, number `ACR-nnnnnn`, at most one DRAFT or POSTED per period) hold a received-not-invoiced accrual at `as_of_date` (the period end) with its `reversal_date` (the next day), `total_base`, and the posting `journal_id` and `reversal_journal_id` (journal source entity `accrual_run`). `accrual_lines` keep, per PO line, the quantities received (net of returns), invoiced and accrued, the PO price, the expense account, currency, rate and amounts. Preparer and approver must differ (database check). The liability is account 2310, mapping `AP_ACCRUALS`.

```mermaid
erDiagram
  fiscal_periods ||--o{ period_close_signoffs : "signed off for"
  fiscal_periods ||--o{ accrual_runs : "accrued at end of"
  accrual_runs ||--|{ accrual_lines : has
  purchase_order_lines ||--o{ accrual_lines : "accrued from"
  journals ||--o| accrual_runs : "posts / reverses"
```

## Fixed assets (Increment 19)

`asset_categories` name the three accounts of a category (`cost_account_id`, `accum_account_id`, `expense_account_id`, all different) with the default `method`, `useful_life_months` and, for reducing balance, `annual_rate`. `fixed_assets` (number `FA-nnnnnn`, DRAFT → ACTIVE → FULLY_DEPRECIATED | DISPOSED, or REJECTED | CANCELLED) hold the cost in base currency, residual value, life and method (copied from the category), where the cost came from (`source` AP_INVOICE with `ap_invoice_id` and `ap_invoice_line_no`, RECLASS or OPENING, and `source_account_id`), the in-service and capitalisation (`posting_date`) dates, opening and running accumulated depreciation and `depreciated_to`. The capitalisation journal (source entity `fixed_asset`) is `journal_id`, null when the cost was already on the cost account.

`depreciation_runs` (number `DEP-nnnnnn`, DRAFT → POSTED | REJECTED | CANCELLED, at most one DRAFT or POSTED per period) post at the period end (source entity `depreciation_run`); `depreciation_lines` keep, per asset, the dates covered, the amount, the accumulated depreciation before, and the facility and accounts used. `asset_disposals` (number `DSP-nnnnnn`, one DRAFT or POSTED per asset) record date, proceeds and bank mapping, and on posting the cost, accumulated depreciation and gain or loss. `asset_transfers` record each move between facilities with its journal. Makers and checkers must differ (database checks).

```mermaid
erDiagram
  asset_categories ||--o{ fixed_assets : classifies
  accounts ||--o{ asset_categories : "cost / accumulated / charge"
  ap_invoices ||--o{ fixed_assets : "capitalised from"
  fixed_assets ||--o{ depreciation_lines : "depreciated by"
  depreciation_runs ||--|{ depreciation_lines : has
  fiscal_periods ||--o{ depreciation_runs : "for"
  fixed_assets ||--o{ asset_disposals : "disposed by"
  fixed_assets ||--o{ asset_transfers : "moved by"
  journals ||--o| fixed_assets : "capitalises"
  journals ||--o| depreciation_runs : posts
  journals ||--o| asset_disposals : posts
  journals ||--|| asset_transfers : posts
```

## Payer file uploads (Increment 20)

`ar_payer_imports` (number `UPL-nnnnnn`, kind REMITTANCE or CLAIM_STATUS, DRAFT → APPLIED | REJECTED | CANCELLED) record the payer, file name, format and SHA-256 (one DRAFT or APPLIED copy per company and kind), the heading row and the columns read and ignored, row, error and warning counts, total paid, the bank mapping for remittances, and what applying did (`result`). `ar_payer_import_lines` keep each row's FinTrack columns only (payment reference and date, currency, invoice, claim and line numbers, payer status and date, claimed, approved, rejected and paid amounts, reason, payer reference), the preview (`check` OK / WARNING / ERROR, `message`, matched `invoice_id` / `claim_id`, `expected_applied`) and after applying the `outcome` (APPLIED, PARTLY_APPLIED, UNAPPLIED, SKIPPED), the remittance created and the amount applied. Uploader and approver must differ (database check).

```mermaid
erDiagram
  ar_payers ||--o{ ar_payer_imports : "file from"
  ar_payer_imports ||--|{ ar_payer_import_lines : has
  ar_payer_import_lines }o--o| ar_invoices : "matched to"
  ar_payer_import_lines }o--o| ar_claims : "decides"
  ar_payer_import_lines }o--o| ar_remittances : "recorded as"
```

## Finance operations KPI register (Increment 21)

`fop_owners` name the owner of a KPI (by catalogue code) for the company or one facility from `effective_from` to `effective_to` (open-ended while current); naming a new owner ends the previous one the day before. `fop_targets` hold a target and amber band in the KPI's unit from `effective_from`, DRAFT → APPROVED | REJECTED (by someone other than the proposer), and SUPERSEDED when another target for the same KPI, scope and date is approved. `fop_results` are frozen results: period key and dates, status (COMPUTED or NO_DATA), numerator, denominator and value, the target, amber band and target id in force, red/amber/green, the owner, and `detail` (note, counts and up to 200 records behind the result). One row per company, scope (`ALL` or a facility id), KPI, frequency and period; a trigger makes rows immutable.

```mermaid
erDiagram
  companies ||--o{ fop_owners : "names"
  companies ||--o{ fop_targets : "sets"
  companies ||--o{ fop_results : "freezes"
  users ||--o{ fop_owners : "owns"
  facilities |o--o{ fop_owners : "for"
  facilities |o--o{ fop_targets : "for"
  fop_targets |o--o{ fop_results : "measured against"
```

## Treasury and cash (Increment 23)

`tr_policy_rules` hold dated rule versions per company or facility, proposed and decided by different people (CHECK). `tr_forecast_snapshots` (unique per company and Monday) keep the frozen 13 weeks as JSON plus the opening, first-week and final closing cash. `tr_release_authorisations` record each signature on a payment run (unique per run and signer). `pc_floats` (status DRAFT → ACTIVE), `pc_vouchers` (number `PCV-nnnnnn`), `pc_replenishments` (number `PCR-nnnnnn`, with the posted journal) and `pc_counts` (append-only, with the denominations) make up petty cash. `tr_cashier_sessions` (unique per company and CliniTrack session id, with version and review) have `tr_cashier_session_tenders`; `ar_remittances` gain `cashier_session_ref`.

```mermaid
erDiagram
  companies ||--o{ tr_policy_rules : rules
  facilities |o--o{ tr_policy_rules : "facility value"
  companies ||--o{ tr_forecast_snapshots : "weekly snapshot"
  companies ||--o{ tr_release_authorisations : "run signatures"
  facilities ||--o{ pc_floats : floats
  pc_floats ||--o{ pc_vouchers : vouchers
  pc_floats ||--o{ pc_replenishments : replenishments
  pc_replenishments |o--o{ pc_vouchers : covers
  pc_replenishments |o--o| journals : posts
  pc_floats ||--o{ pc_counts : counts
  facilities ||--o{ tr_cashier_sessions : sessions
  tr_cashier_sessions ||--|{ tr_cashier_session_tenders : tenders
  tr_cashier_sessions |o..o{ ar_remittances : "cashier_session_ref"
```

## Finance intelligence (Increment 28)

`fi_runs` is one analysis: date looked at, status, each part's control totals, what was refused, and a SHA-256 of everything sent to the engine (one active run per company, one scheduled run a day). `fi_forecasts` holds the budget and cash forecasts exactly as accepted. `fi_findings` (unique per company and fingerprint) holds the finding, who was involved in its records, and the investigation; checks in the database keep involved people from being the officer or reviewer and require a second person to close high and critical ones. `fi_finding_transactions` are the source records (`entity_type`, `entity_id`), `fi_finding_events` the history. Forecasts, transactions, events and closed findings cannot be changed or deleted. `fi_domain_officers` names who gets new findings of each area.

```mermaid
erDiagram
  companies ||--o{ fi_runs : analyses
  fi_runs ||--o{ fi_forecasts : produces
  fi_runs ||--o{ fi_findings : "first raised by"
  fi_findings ||--o{ fi_finding_transactions : "is about"
  fi_findings ||--o{ fi_finding_events : history
  users |o--o{ fi_findings : "assigned to"
  bg_vote_heads |o--o{ fi_findings : "cost centre"
  accounts |o--o{ fi_findings : account
  journals |o--o| fi_findings : "draft correction"
  companies ||--o{ fi_domain_officers : "officer per area"
```

## Banking adapters (Increment 27)

`bk_connections` (one per bank account) hold the provider (EQUITY_STUB, MPESA_DARAJA), environment, short codes and initiator, the encrypted credentials and the hash of the callback token. `bk_transfers` (unique per source type and run item) are the instructions sent: amount, masked payee, reference, status (SUBMITTED, PAID, FAILED), provider reference, receipt, value date, the last problem with the provider, and when the result was applied to the run. `bk_mpesa_c2b` (unique per M-PESA code) are the paybill payments Daraja confirmed. `ar_remittances` gain `payment_reference` (the M-PESA code, card or bank reference CliniTrack sends, indexed per company), which paybill payments match on.

```mermaid
erDiagram
  cb_bank_accounts ||--o| bk_connections : "connected to"
  bk_connections ||--o{ bk_transfers : sends
  ap_payment_run_items ||--o| bk_transfers : "AP_PAYMENT_ITEM"
  pr_pay_run_items ||--o| bk_transfers : "PAY_RUN_ITEM"
  users ||--o{ bk_transfers : "sent by"
  bk_connections ||--o{ bk_mpesa_c2b : "paybill payments"
  bk_mpesa_c2b |o..o| ar_remittances : "M-PESA code = payment_reference"
```

## Data feeds (Increment 26)

`bl_day_summaries` hold CliniTrack's rendered and billed counts and values per facility, business day and department (unique; a later version of the day replaces its rows). `bl_unbilled_items` (unique per company, facility and CliniTrack item reference) are the services still unbilled, OPEN until a later day's list no longer has them (then CLEARED with the date), with the root cause and note. `sc_stock_out_summaries` (unique per company, facility and month) hold SupplyTrack's essential items requested and stock-out incidents. `ar_payers` gain `submission_window_days`; `ar_invoices` gain `clinical_signoff_at` and `finalized_at`; `ar_claims` gain `discharge_at` and `dispatched_at`; `ar_claim_lines` gain `rejection_category`; `pr_batches` gain `salary_date` and `correction_value`.

```mermaid
erDiagram
  companies ||--o{ bl_day_summaries : "rendered vs billed"
  facilities ||--o{ bl_day_summaries : facility
  companies ||--o{ bl_unbilled_items : "unbilled services"
  facilities ||--o{ bl_unbilled_items : facility
  users |o--o{ bl_unbilled_items : "noted by"
  companies ||--o{ sc_stock_out_summaries : "stock-outs"
  facilities ||--o{ sc_stock_out_summaries : facility
```

## Tariff governance (Increment 25)

`trf_services` (unique per company and code) are the chargemaster, with `trf_package_components` for packages. `trf_prices` are the approved versions per service, payer (null: cash) and scheme, with the change request they came from; never changed. `trf_change_requests` (number `TCR-nnnnnn`) have `trf_change_lines` (one per service, payer and scheme; the price in force when added and the proposed price) with `trf_cost_lines`, and `trf_approvals` (one per member). `trf_item_costs` and `trf_staff_rates` are dated cost lists. `trf_review_schedules` (one per company and department) have `trf_reviews` (one per due date); a change request can point at the review it came from. `trf_price_exceptions` (one per invoice line) hold the billed and approved prices, the result and how it was settled. `ar_invoices` gain `scheme_code`; `ar_invoice_lines` gain `service_code`, `quantity` and `unit_price`.

```mermaid
erDiagram
  companies ||--o{ trf_services : chargemaster
  trf_services ||--o{ trf_package_components : components
  trf_services ||--o{ trf_prices : prices
  ar_payers |o--o{ trf_prices : "payer price"
  trf_change_requests ||--o{ trf_change_lines : lines
  trf_change_lines ||--o{ trf_cost_lines : costs
  trf_change_requests ||--o{ trf_approvals : committee
  trf_change_requests ||--o{ trf_prices : "approved as"
  companies ||--o{ trf_item_costs : "item costs"
  companies ||--o{ trf_staff_rates : "staff rates"
  trf_review_schedules ||--o{ trf_reviews : reviews
  trf_reviews |o..o{ trf_change_requests : "led to"
  ar_invoice_lines ||--o| trf_price_exceptions : "price check"
```

## Reconciliation and reporting governance (Increment 24)

`accounts` gain `cash_flow_class` (null: derived). `doc_files` hold every supporting document (entity type and id, SHA-256, size, storage driver and key, retain-until, removal with reason; never deleted). `gl_recon_accounts` is the register (unique per company and account; preparer ≠ reviewer). `gl_reconciliations` (unique per register entry and period; DRAFT → PREPARED → REVIEWED, with the ledger balance stored at preparation) have `gl_recon_items`. `cmp_obligations` (unique per company and code) generate `cmp_due_items` (unique per obligation and period label, with the instalment number and amount for instalment tax). `cmp_licences` have `cmp_licence_renewals`; `cmp_reminders` (unique per kind, entity and stage) make each reminder go once.

```mermaid
erDiagram
  companies ||--o{ doc_files : documents
  companies ||--o{ gl_recon_accounts : register
  accounts ||--o| gl_recon_accounts : "register entry"
  users ||--o{ gl_recon_accounts : "preparer / reviewer"
  gl_recon_accounts ||--o{ gl_reconciliations : "per period"
  fiscal_periods ||--o{ gl_reconciliations : period
  gl_reconciliations ||--o{ gl_recon_items : items
  companies ||--o{ cmp_obligations : obligations
  cmp_obligations ||--o{ cmp_due_items : "due items"
  companies ||--o{ cmp_licences : licences
  facilities |o--o{ cmp_licences : facility
  cmp_licences ||--o{ cmp_licence_renewals : renewals
  journals |o..o{ doc_files : "entity JOURNAL"
  gl_reconciliations |o..o{ doc_files : "entity RECONCILIATION"
  cmp_due_items |o..o{ doc_files : "entity COMPLIANCE_ITEM"
  cmp_licences |o..o{ doc_files : "entity LICENCE"
```

## Credit control (Increment 22)

`ar_credit_accounts` hold one row per payer: the approved limit, review date and assessment (from the approved `ar_credit_reviews` row), contact details for letters, unbilled work in progress and the last measured exposure, oldest days past due and status. `ar_credit_reviews` are proposed and decided by different people (CHECK). `ar_credit_settings` hold the company's thresholds. `ar_dunning_rules` are the ladder steps. `ar_letter_templates` point at their current version in `ar_letter_template_versions` (append-only). `ar_letters` (number `LTR-nnnnnn`) record the rendered subject and body, channel, recipient, status and attempts; `ar_letter_items` (append-only, unique per item and step) the items each letter covered. `ar_payment_plans` (number `PPL-nnnnnn`) have `ar_payment_plan_instalments`. `ar_write_offs` gain the first approver for large write-offs.

```mermaid
erDiagram
  ar_payers ||--|| ar_credit_accounts : "credit account"
  ar_payers ||--o{ ar_credit_reviews : "limit reviews"
  ar_credit_reviews |o--o| ar_credit_accounts : "approved limit"
  ar_letter_templates ||--|{ ar_letter_template_versions : versions
  ar_letter_template_versions ||--o{ ar_letters : "rendered from"
  ar_payers ||--o{ ar_letters : "sent to"
  ar_letters ||--|{ ar_letter_items : covers
  ar_items ||--o{ ar_letter_items : "step reached"
  ar_payers |o--o{ ar_payment_plans : "plan for"
  ar_payment_plans ||--|{ ar_payment_plan_instalments : instalments
```
