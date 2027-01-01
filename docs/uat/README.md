# User acceptance testing (UAT)

Everything the finance team needs to test FinTrack before go-live:

* **The UAT company.** A demo hospital group with months of realistic activity in every module, built with one command.
* **Test scripts.** 109 step-by-step cases, one tester per case: [test-scripts.md](test-scripts.md).
* **The workbook.** The same cases in Excel, with result, defect and sign-off sheets: [FinTrack-UAT-workbook.xlsx](FinTrack-UAT-workbook.xlsx).
* **Sample payer files** for AR-08 and AR-09, laid out like SHA's own exports: [files/](files/).

## 1. Set up the UAT environment

Use a separate environment with its own database. Never use production.

1. Deploy the API, worker and web app as for production ([deployment.md](../deployment.md)), with `NODE_ENV` not set to `production`.
2. Run `prisma migrate deploy` on the empty UAT database.
3. With the API and worker running, build the company:

   ```bash
   pnpm --filter @fintrack/api uat:build
   ```

   * The build takes about half a minute. It sends signed CliniTrack, SupplyTrack and PeopleTrack events and makes the same API calls the finance team would, so every number on screen was produced by the real system.
   * It needs `DATABASE_URL`, plus the same `JWT_SECRET` and `INTEGRATION_SECRET_*` values as the API.
   * The API address comes from `UAT_API_URL` and defaults to `http://localhost:4000/api/v1`.
   * Finance intelligence (FI-01 to FI-05) needs the analysis engine: set `INTELLIGENCE_URL` and `INTELLIGENCE_SERVICE_TOKEN` on the API and the worker, and `INTELLIGENCE_DAILY_RUN=false` on the worker so that the findings match the cases. Without an engine the build skips this step.
   * M-PESA (BK-04, BK-05) needs Daraja. Either give the MPESA-PB connection real Daraja sandbox credentials after the build, or run the test double (`pnpm --filter @fintrack/api dev:daraja`, port 4600), start the API with `DARAJA_BASE_URL=http://localhost:4600` and `PUBLIC_API_URL` set to the API's own address, and run the build with `DEV_DARAJA_URL=http://localhost:4600` so it also creates three paybill payments.
4. The build writes `uat-tokens.json`, which holds a sign-in token for every tester (valid 14 days; set `UAT_TOKEN_TTL_SECONDS` to change it).
   * Give each tester only their own token.
   * Delete the file when UAT ends.
   * Until SynergyOne Identity is connected to the UAT environment (`OIDC_ISSUER`, `OIDC_CLIENT_ID` on the API), testers paste the token on the sign-in page, under *Development sign-in*. Once it is, testers sign in with their SynergyOne accounts, provided their emails match the UAT users (or the users' emails are changed to match), and case X-04 can be run.

To rebuild from scratch, use a fresh database. On a database that already has data (a developer's machine), set `UAT_SUFFIX=U1`. The build then creates company `HOSPU1`, and every document number ends in `-U1`.

## 2. What the UAT company contains

The demo year is 2026, and most activity falls in October and November. Some items are deliberately left half-done, so that testers have real work to finish.

| Area | What is there | Left for testers |
|---|---|---|
| General ledger | Chart of accounts and mappings; 2026 and 2027 periods; four posted journals | A validated journal to approve (GL-03) |
| Month-end close | November with real open items: an unposted journal, a match exception, a dead-lettered duplicate, unreconciled accounts, unrevalued USD balances, and haematology reagents (PO-2003) received on 26 Nov with no invoice | The checklist (CL-01), the received-not-invoiced accrual (CL-02), sign-offs and soft-close (CL-03), the statements (CL-04) |
| Fixed assets | Categories *Medical equipment* (1600/1610/6600) and *Buildings and improvements* (1700/1710/6600); FA-000001 CT scanner brought in from the old system at 1 Oct 2026 (4,800,000, 1,650,000 depreciated); the USD ultrasound probes (SHL-90311, 1,242,624 on 1600) not yet on the register; 1,000,000 of maternity theatre works in 1650 Capital Work in Progress | Capitalisation (FA-01, FA-02), the November depreciation run (FA-03), transfer and sale (FA-04), register vs ledger and the close checks (FA-05) |
| Accounts payable | 4 suppliers, 6 POs with goods received, 6 invoices (one 6% over the PO price), a resent duplicate (refused), a payment run; a contractor (Jenga Builders) with a paid mobilisation advance ADV-000001 and a first certificate JBL-IPC-01 holding 100,000 retention; 12 boxes of gloves returned (RTN-0412) with KMS-9015 on hold | The price exception (AP-01), a bank result to record (AP-04), invoices to pay (AP-03), the advance to apply (AP-06), retention to release (AP-07), the return to close (AP-08), a deposit to raise (AP-09) |
| Receivables & claims | 9 invoices (SHA, insurers with co-pays, corporate, government, patients), 4 claims (approved, queried, submitted), 3 remittances, cashier receipts, a dispute, a promise, a provision run | An unmatched corporate payment (AR-03), a write-off to approve (AR-05) |
| Payroll | October paid, remitted and locked; November corrected to version 2 and posted, with one bank payment failed; an adjustment | Kisumu batch to approve (PR-01), M-PESA run to release (PR-03), failed payment to re-pay (PR-04), PAYE remittance to approve (PR-05) |
| Doctors' fees | 5 doctors, one under each contract model; fee lines and collections; 2 paid advances; October settlement with one failed payment | An advance to approve (DR-02), November settlement (DR-03) |
| Budgets | 8 vote heads, FY2026 budget with a virement and a supplementary, requisitions and POs (one over budget, one cancelled), allocation rules and an approved run | Another supplementary (BG-02) and an allocation run to approve (BG-03) |
| Cash & bank | Bank, M-PESA and cash accounts; November statement imported and auto-matched; charges and interest posted; a reconciliation submitted at zero difference | A bulk payment to match (CB-01), a suspense entry (CB-02), the reconciliation (CB-03), a refund (CB-04) |
| KPIs & reports | Approved targets for four roles, portfolios, November scorecards (reviewed and published), an appeal; two pack schedules; forecast items | Targets drafted for Q1 2027 (KP-02) |
| Data protection | Logged statement views, a legal hold, a released hold, three data subject requests | Holds and requests (DP-01 to DP-03) |
| Foreign exchange | Daily USD and EUR rates imported from a CBK-style file and approved; a USD bank account; a US-dollar insurer (Cigna) with one invoice paid and one open; a US-dollar supplier invoice (Siemens) and an open US-dollar PO (PO-3002) | The 30 Nov USD rate (FX-01), a USD receipt (FX-02), a USD to KES conversion (FX-03), the November revaluation (FX-04), the PO's shilling commitment (BG-04) |
| Users and access | A System Administrator; Peter Leaver with AR Officer | A new starter's AP Officer grant (AC-01) and Faith's conflicting Treasury Officer grant (AC-02) to decide; Peter to disable (AC-03) |
| Banking links | EQ-OPS connected to Equity Bank (stub) and MPESA-PB to M-PESA (Daraja, sandbox); a released supplier run for Crown Healthcare and Surgipharm, not yet sent; with the Daraja test double, three paybill payments (one receipted, one not, one for a different amount) | Sending the run and following the results (BK-02), the statement (BK-03), the paybill payments (BK-04), the M-PESA pay run through Daraja (BK-05) |
| Finance intelligence | One analysis as of 30 Nov 2026; a reclassification of 45,000 posted twice (12 and 17 Nov); two vote heads over budget; a cash shortfall; late payers | Investigating the duplicate (FI-02, FI-03), drafting its correction (FI-04) |
| Finance operations KPIs | The 24 framework default targets from 1 Oct 2026, proposed by the Finance Controller; Rose Credit Control Manager owns 3.1 Days sales outstanding; Tom Billing Lead holds the KPI owner role | Approving the targets and freezing (FO-02), naming owners (FO-03) |

## 3. Running the tests

1. Agree who plays each role (the *Testers* sheet).
   * One person may cover several roles. Maker-checker cases still need two different sign-ins.
2. Work area by area, in the order of the cases. Some cases change data that later cases read.
3. Record the result of each case in the workbook, and log every failure on the *Defects* sheet.
   * A **control** case passes when the system refuses the action.
4. Fixed defects are re-tested in the same environment. Each area owner signs the *Sign-off* sheet, and the Finance Director signs last.

## 4. For developers

* The cases live in `apps/api/scripts/uat/cases.ts`.
* After changing them, run `pnpm --filter @fintrack/api uat:docs` to regenerate `test-scripts.md`, the workbook and the sample files.
* CI builds the UAT company on every pull request. It then runs the browser tests and the concurrent settlement load test against it (`pnpm --filter @fintrack/api load:settlement`).
* The load test changes data, so never run it on the environment the finance team is testing.
