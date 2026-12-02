# Acceptance criteria traceability

Each acceptance test named in the FinTrack specification, and the automated test that proves it. Integration tests run against real PostgreSQL (`apps/api/test`). Unit tests cover the pure engines (`apps/api/src/**/*.spec.ts`, `packages/shared/src/*.spec.ts`). CI runs all of them on every pull request, plus the browser end-to-end suite (`apps/web/e2e`).

| Specification test | Where it is proven |
|---|---|
| **Duplicate invoices** | AP: `ap.int.spec.ts`: *rejects hard duplicate invoices (formatting variants) and never posts them twice*; *flags a soft duplicate … for review*; `matching.spec.ts`: *treats formatting variants as the same invoice*. Integration: `integration.int.spec.ts`: *treats redelivery of the same event as a duplicate and never double-posts* |
| **3-way matching tolerance** | `ap.int.spec.ts`: *accepts price variance inside tolerance and routes variance beyond it to the exception queue (never posted)*; *flags invoicing beyond received quantity (3-way) …*; *keeps non-PO invoices in a controlled exception …*; `matching.spec.ts` (price %, absolute cap, quantity, tax, currency) |
| **Partial AP settlement** | `ap.int.spec.ts`: *settles partially then fully, posting withholding separately and exactly* |
| **Supplier credit notes** | `ap.int.spec.ts`: *applies supplier credit notes against the original invoice* |
| **Payroll run replay** | `payroll.int.spec.ts`: *prevents payroll run replay: same version, same content under a new id, and a second regular run for the period*; `integration.int.spec.ts`: *does not repost the same source version delivered under a new event_id* |
| **Statutory liability settlement** | `payroll.int.spec.ts`: *settles statutory liabilities through approved remittances, with ageing and no overpayment* |
| **Payment failures** | `ap.int.spec.ts`: *handles payment failures: rejected items post nothing; returned payments are reversed*; `payroll.int.spec.ts`: *… failed and returned payments are re-queued* |
| **Invoice-line remittance matching** | `ar.int.spec.ts`: *matches one remittance to many invoices at line level, keeping unmatched cash unapplied*; `remittance-matching.spec.ts` (line-specific advice, FIFO, claim-level advice, many-to-many) |
| **Doctor advances** | `doctors.int.spec.ts`: *RETENTION_ADVANCE: advance within the approved limit, over-allocation refused, concurrent approvals serialised, recovered from first collect*; *HYBRID_ADVANCE …* |
| **Over-allocation** | `ap.int.spec.ts`: *prevents over-allocation, including across concurrent payment runs*; `ar.int.spec.ts`: *prevents over-allocation, including concurrent allocations of the same item*; `payroll.int.spec.ts`: *never pays more than the open net pay*; `budgets.int.spec.ts` (allocation rules on matched cash only) |
| **Concurrent settlement** | `ap.int.spec.ts`: *records each payment result exactly once under concurrent bank callbacks*; `payroll.int.spec.ts`: *serialises concurrent pay runs and remittances so nothing is scheduled twice*; `doctors.int.spec.ts`: *posts an entitlement change exactly once under concurrent syncs*; `cash.int.spec.ts`: *lets one of two concurrent matches win*; `ledger.int.spec.ts`: *posts a journal exactly once under concurrent post requests*; `integration.int.spec.ts`: *processes an event exactly once under concurrent workers* |
| **Ledger balancing** (per currency and company) | `ledger.int.spec.ts`: *rejects unbalanced journals before they are stored*; *requires each currency to balance independently*; *refuses to post an unbalanced journal even via raw SQL*; `balance.spec.ts`; plus a sub-ledger-to-GL reconciliation check in each of AP, AR, payroll, doctors and cash |

## Other requirements from the specification

| Requirement | Where it is proven |
|---|---|
| Traceability upstream ↔ downstream; reruns never duplicate postings | `integration.int.spec.ts`: *ingests, posts a balanced journal and links it to the source event*; *applies a corrected version as reversal + repost …* |
| Signed, idempotent ingestion; retry and dead-letter | `integration.int.spec.ts` (signatures, event_id reuse, retries, dead-letter, replay); `signature.spec.ts` |
| Maker-checker, separation of duties, approval limits | `ledger.int.spec.ts`: *maker cannot approve own journal*; equivalents in every sub-ledger suite; `kpis-reports.int.spec.ts`: target sets, scorecards and appeals; `privacy.int.spec.ts`: legal hold release |
| Immutable posting, reversal-only corrections, period locks | `ledger.int.spec.ts`: *makes posted lines and headers immutable*; *corrects posted journals only by reversal*; *blocks posting into a soft-closed period …*; `payroll.int.spec.ts`: *locks a payroll period …* |
| Tamper-evident audit log | `ledger.int.spec.ts`: *keeps the audit log append-only and hash-chain verifiable* |
| Claim status separate from settlement | `ar.int.spec.ts`: *tracks claim status separately from settlement, and blocks double claiming* |
| Payer and patient debtors without double counting | `ar.int.spec.ts`: *splits each invoice line into payer and patient items, recognising revenue once* |
| Vote-head allocation is not a bank transfer or expense; commitments relieved | `budgets.int.spec.ts` (requisition → PO → GRN → invoice; allocations memo-only; claw-back) |
| KPIs: approved targets, payer delays excluded, review and appeal | `kpis-reports.int.spec.ts` |
| PDF/Excel export and scheduled packs | `kpis-reports.int.spec.ts`: *packs render PDF and Excel …*; *schedules run once per slot …* |
| Data protection: encryption, access logging, retention, requests | `privacy.int.spec.ts`; `pii.spec.ts`; `privacy.spec.ts` |
| Single sign-on: OIDC code + PKCE, ID token checks, linking, refusals, sessions, sign-out and revocation | `sso.int.spec.ts`; `sessions.spec.ts`; `security.spec.ts`; browser `sso.spec.ts` against the stand-in provider |
| Users and roles: maker-checker grants and removals, no self-change, role conflicts flagged and re-checked, scope, immediate disable, last administrator kept | `access.int.spec.ts`; `access.spec.ts` (shared) |
| Supplier prepayments (maker-checker, paid by payment run, applied to invoices, undo), retention release, purchase returns holding invoiced goods until credited | `ap-advances.int.spec.ts` |
| Month-end close: checklist measured live, controller sign-off with reason (lapses when figures change), soft-close and lock gated; received-not-invoiced accrual (maker-checker, stale check, posted and reversed, kept out of budget actuals); income statement and balance sheet | `close.int.spec.ts`; `ledger.int.spec.ts` (*period locks*); `budgets.int.spec.ts`: *a received-not-invoiced accrual and its reversal are not budget actuals …*; browser `close.spec.ts` |
| Fixed assets: categories, capitalisation from invoice lines, work in progress and opening balances (maker-checker, never more than the source holds), monthly depreciation (pro rata, catch-up, residual, stale check), transfers and disposals with gain or loss, register vs ledger, close checks, register report | `assets.int.spec.ts`; `assets.spec.ts` (shared, depreciation arithmetic); browser `assets.spec.ts` |
| Payer files: remittance advices and claim status reports from SHA and insurers (CSV and Excel, headings found by name, templates), preview before anything posts, maker-checker apply that records claim decisions and remittances once, errors block the file, other columns never kept | `payer-imports.int.spec.ts`; `payer-files.spec.ts` (shared); browser `payer-uploads.spec.ts`; load test (concurrent uploads and applies) |
| Foreign-currency budget commitments at the booking rate; waiting without a rate, converted on approval | `budgets.int.spec.ts`: *foreign-currency commitments count at their booking rate …* |
| Multi-currency: rate register maker-checker and import, foreign AR/AP with realised differences, cross-currency transfers, month-end revaluation and reversal | `fx.int.spec.ts`; `fx.spec.ts` (shared); `balance.spec.ts` |
| Go-live hardening: security headers, rate limits, token checks, production config check | `hardening.int.spec.ts`; `security.spec.ts` |
| Finance operations KPI register: 24 framework KPIs, owners holding the owner role, targets approved by a second person, computed results with the records behind them, visibility, frozen results that never change, pack section | `fop.int.spec.ts`; `fop.spec.ts` (shared) |
| Credit control: limits approved by a second person; an account over its limit is suspended and CliniTrack is told once; a 61-day item gets the second reminder once, then the legal referral at 90; versioned wording changed only by credit administrators; email and print dispatch with retry; payment plans kept or broken; two approvers for large write-offs | `credit.int.spec.ts`; `credit.spec.ts` (shared) |
| Every screen works for every role, with no outside requests; maker-checker through the UI | Browser end-to-end on the UAT company: `apps/web/e2e/pages.spec.ts`, `journal.spec.ts`, `ap-payment.spec.ts`, `ar-remittance.spec.ts`, `access.spec.ts` (CI job `e2e`) |
| Concurrent settlement under load | `apps/api/scripts/load/concurrent-settlement.ts` (CI job `e2e`): 25 simultaneous payments of one invoice and 25 allocations of the same cash, exactly one wins |
| User acceptance by the finance team | [uat/](uat/README.md): UAT company, 81 test scripts, workbook and sign-off |
