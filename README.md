# FinTrack

Financial system of record for multi-facility hospitals, part of the SynergyOne Track family
(CliniTrack · SupplyTrack · PeopleTrack · **FinTrack**).

Source applications own operational workflows; FinTrack owns financial posting, settlement and reconciled balances.

## Delivered so far

**Increment 28: Finance intelligence, first phase.**

* *Finance intelligence agent*: reads the ledger and sub-ledgers in a read-only transaction, ties what it read to the ledger, then looks for duplicates, unusual payments and cash movements, adjustments to check and spending trends, and forecasts budgets and thirteen weeks of cash. A new private Python service (`apps/intelligence`, FastAPI) does the statistics; it has no database access and gets amounts and random identifiers, never names.
* *Findings*: each has a reference, category, period, department or cost centre, account, source transactions, exposure, risk, evidence, explanation, confidence, recommended action, officer and status. An officer investigates and concludes; high and critical findings need a second person. Nobody handles a finding about their own work.
* *It only recommends*: it cannot post, pay, change a budget or reconciliation, or write off. A proposed correction can become a draft journal, which goes through the usual approval.
* *Dashboard*: performance, revenue and expenditure, liquidity and cash-flow forecast, budget utilisation, ageing, collections, departments and open findings, each limited to what the reader may see. Findings lead to their source records.
* *Explanations*: standard text by default. Claude can reword them once switched on; every figure is checked against the evidence.
* *New role* Hospital Executive (read only, no payroll). *New rules*: smallest finding worth raising, and lowest cash balance. UAT cases FI-01 to FI-05. Details, limits and later phases are in [docs/finance-intelligence.md](docs/finance-intelligence.md).

**CliniTrack payments by visit, and revenue accounts.**

* *Payments before the bill*: a payment CliniTrack takes for a visit (pay before service, an admission or surgical deposit) is held until that visit's invoice arrives, then applied to it automatically. It never clears a bill from another visit. `clinitrack.payment.received` has a new optional `encounter_ref`, filled from the visit CliniTrack already sends. Payments received before this change have no visit recorded and are still matched by hand.
* *Revenue accounts*: imaging (4030), procedures (4040), consumables (4050), ward and bed days (4060) and other patient services (4090) each post to their own account. *General ledger → Revenue accounts* shows and changes the account for each service type (`account:manage`), with the number of invoices waiting for one.

**Increment 27: Banking adapters (Equity Bank stub and M-PESA Daraja).**

* *Bank connections*: each bank or M-PESA account can be connected to its channel: bank accounts to Equity Bank, M-PESA accounts to Safaricom's Daraja API, in the sandbox or production. Only cash approvers (`cash:approve`) create or change a connection; credentials are encrypted, never shown again, and every change is audited without their values.
* *One adapter interface* (`apps/api/src/banking/adapters/adapter.ts`): send a payment instruction, ask for its status, fetch a statement, register collection URLs. Equity Bank is a stub that behaves like the real link (instructions out, status and statements in), so the real Equity API replaces one class (answer to question 6). M-PESA uses Daraja: B2C for payouts (`SalaryPayment` for salaries, `BusinessPayment` for suppliers) and C2B for paybill collections.
* *Sending runs*: a released supplier payment run or salary pay run is sent, from its page, to the connection of the account it pays from (`POST /banking/send`, by someone with the run's pay-execute permission who did not prepare it). Items already sent are skipped. Nothing is posted when a run is sent: each result is applied to its run item through the same code as a result typed in by hand, so a paid item posts its journal and a failed one stays open for a later run. Salary results post one journal per arrival.
* *Results*: the Equity stub is asked every 5 minutes by the worker (or with *Check payments now*); Daraja posts each B2C result to FinTrack's callback URL. When the channel gives no clear answer (network failure, M-PESA queue time-out) the payment is left open for a person to settle with the receipt number after checking the bank or the M-PESA portal: never failed or sent again automatically.
* *Statements*: *Fetch statement* imports the Equity statement from the day after the last one to today through the existing statement import (continuity, duplicate and reconciliation checks, auto-matching). Daraja has no statement API; M-PESA statements are still imported as files.
* *Paybill payments*: Daraja's C2B confirmations are kept once each and matched to the CliniTrack receipt whose payment reference is the M-PESA code: receipted, no receipt, or amount differs. `clinitrack.payment.received` has a new optional `payment_reference` (M-PESA code, card or bank reference), kept apart from the receipt number, which belongs to CliniTrack whatever the payment method.
* *M-PESA rounding*: M-PESA moves whole shillings, so salary net pay paid by M-PESA is rounded down to the shilling; the cents are posted to Payroll rounding (4980, mapping `PAYROLL_ROUNDING`) and the employee's net pay counts as paid.
* *Screens*: Bank connections and M-PESA paybill under Cash & bank, and a *Bank link* panel on supplier and salary runs. A Daraja test double (`pnpm --filter @fintrack/api dev:daraja`) answers like the sandbox for development, CI and UAT. UAT cases BK-01 to BK-06.
* *M-PESA go-live checks*: each connection lists what production needs (credentials, an encrypted security credential, short codes and initiator, a public HTTPS callback address without the words Safaricom blocks, no test-double override) and cannot be switched to production until those pass; a production run is checked again before it is sent. *Test sign-in and callback address* signs in to Daraja and calls FinTrack's public address without moving money. The Equity stub never goes to production. Steps with Safaricom are in the runbook (*M-PESA go-live*).

**Increment 26: Data feeds from CliniTrack, PeopleTrack and SupplyTrack.**

FinTrack defines these contracts in `packages/shared` (decision 5); each app owns sending them. Every new field is optional, so the apps can start sending them in their own time, and the UAT build (`pnpm --filter @fintrack/api uat:build`) sends every one of them as a working example.

* *Daily rendered versus billed*: CliniTrack sends `clinitrack.billing.daily_summary` once a day per facility: for each department, the services rendered (clinically signed off) and billed, with their values, and every service still unbilled that evening. A later version of a day replaces it.
* *Unbilled services and revenue leakage report*: the gap between rendered and billed by department and day, and each unbilled service from the day it first appears until a later summary no longer lists it (then it shows as billed). A service still unbilled after the rules-table age (`BILLING_UNBILLED_NOTE_DAYS`, default 2 days) needs a root cause and a note from billing (ar:manage); the audit trail keeps every note.
* *Claims time bar*: each payer has a submission window in days from the invoice date (payer master data, ar:approve). Invoices whose payer share is open and on no claim are listed as the deadline nears (rules table `CLAIM_TIME_BAR_WARN_DAYS`, default 7) and once it has passed.
* *New fields on existing events*: clinical sign-off and finalisation times on invoices; discharge and clean-claim dispatch times on claims (a resubmission keeps the first dispatch); a rejection reason category on adjudicated lines (price mismatch, eligibility, pre-authorisation, documentation, coding, duplicate, time bar, benefit limit, other); the salary date and the value of corrections on PeopleTrack payroll batches.
* *SupplyTrack stock-outs*: `supplytrack.stock_out.monthly` per facility and month: essential items requested and how many met a stock-out, with the items behind them.
* *KPIs*: 1.1 billing completeness, 1.3 sign-off to invoice, 2.1 discharge to dispatch and 8.3 stock-out rate are now measured; 6.3 also counts price-mismatch rejections; 7.1 counts corrections PeopleTrack reports, and 7.2 measures against the salary date. All 24 framework KPIs are now computed.
* *Screens*: Unbilled services and Claims time bar under Receivables & claims; UAT cases FD-01 to FD-05.

**Increment 25: Tariff governance.**

* *Chargemaster* (answer to question 1): CliniTrack owns the list of services and sends `clinitrack.service.upserted` (code, name, category, department, active, and the components of a package such as a normal delivery or a Caesarean section); a go-live import (CSV or Excel) loads the rest, checking every row before saving anything. CliniTrack also owns the price list and FinTrack keeps a copy (Isaya, 28 Dec 2026; this replaces the first answer to question 2): CliniTrack's `prices.updated` messages carry each changed item with all its prices.
* *Approved prices* per service and payer, with an optional payer scheme (e.g. SHA inpatient), as dated versions that never change. The price for a date is the scheme price, else the payer's price, else the cash price (question 6). A lookup endpoint gives the price in force for any service, payer, scheme and date.
* *Price change requests* with a margin: each line has the proposed fee and its direct costs: items from the item cost list, staff time in minutes at the cadre's hourly cost rate, and other costs. Item costs are imported as versions (SupplyTrack will send them later); staff cost rates are proposed by the tariff team and approved by another person (question 3).
* *Tariff Committee approval* (question 4): a new role, *Tariff committee member*. A request needs approvals from different committee members (rules table `TARIFF_COMMITTEE_APPROVALS`, default 2); the proposer never counts, and one rejection with a reason ends it. The last approval writes the prices from the requested date (or the approval date, if that has passed) and publishes them to CliniTrack as `fintrack.tariff.published` in the same transaction. A price change made here therefore takes effect only on its date and after committee approval. With CliniTrack connected (`CLINITRACK_INBOUND_URL`, `CLINITRACK_INBOUND_TOKEN`), the worker sends it to CliniTrack, and the prices are written here only when CliniTrack accepts them (A-TAR-09).
* *Departmental review schedule*: each department's prices are reviewed quarterly, half-yearly or yearly; reviews are laid out to the end of next year by the worker, recorded with their outcome and the change request they led to, and shown as done on time, done late, due or overdue.
* *Billed price check*: CliniTrack invoice lines may now carry `service_code`, `quantity` and `unit_price` (and the invoice a `scheme_code`). Each such line is compared with the approved price for its payer, scheme and invoice date when the invoice arrives; lines above or below the tariff (beyond the rules-table tolerance, `TARIFF_PRICE_TOLERANCE`), without an approved price or with an unknown service go to the exception list that day. They are flagged only, never credited (question 5); a later invoice version settles them, or the tariff team records how they were settled.
* KPIs 6.1 (services with approved tariffs), 6.2 (scheduled reviews completed) and 6.3 (tariff-related billing errors) are now measured (20 KPIs computed). New permissions `tariff:read`, `tariff:manage` and `tariff:approve`.
* *Screens* under a new Tariff menu (chargemaster, price changes, costs for pricing, reviews, billed price exceptions), two new management pack sections, UAT cases TAR-01 to TAR-06.

**Increment 24: Reconciliation and reporting governance.**

* *Balance sheet reconciliation register* (C4): each balance sheet account gets a named preparer, a different reviewer and a frequency (monthly, quarterly or yearly), set by the Finance Controller. Each period the preparer starts the reconciliation, records the supporting balance and its source, and explains any difference item by item; it is submitted only when nothing is unexplained and signed off by the named reviewer, never the preparer. Bank accounts take their support and items from the approved bank reconciliation at the period end; receivables, payables, payroll, doctors' fund and other control accounts take theirs from the sub-ledger. A posting that later changes the period-end balance marks the reconciliation *Ledger moved*.
* *13th close checklist item* "Balance sheet reconciliations reviewed": a period does not pass while an account that is due is unreviewed, stale or missing from the register; the Finance Controller can still sign it off with a reason. KPI 5.2 (reconciliations reviewed) is now measured.
* *Supporting documents* (C5, decision 8): files on journals, reconciliations, compliance submissions and licences, stored in MinIO or any S3-compatible store (a local folder in development). Each file is hashed (SHA-256) on upload and checked on every download; a file that no longer matches is refused and logged. Documents are never deleted: removing one only hides it, with a reason, and the stored copy is kept at least 7 years (rules table). Manual journals above 100,000 (rules table, `JOURNAL_ATTACHMENT_ABOVE`) need a document before validation and approval; journals from CliniTrack, SupplyTrack and PeopleTrack are exempt.
* *Compliance calendar* (answer to question 9): obligations generate their due items a year ahead: PAYE, SHIF, NSSF and housing levy on the 9th, withholding tax and VAT on the 20th, instalment tax as four 25% payments on 20 April, June, September and December, the income tax return six months after the year end, and the monthly management accounts. A submission needs its date, the acknowledgement reference and at least one attached proof; once recorded it cannot change. On-time share feeds KPI 5.3 (now measured; 17 KPIs computed). New permissions `compliance:read`, `compliance:manage` and `compliance:admin`.
* *Licences and renewals*: regulatory licences per company or facility with an expiry date, a reminder window and an owner, who is emailed (Mailtrap) when the licence enters the window and again if it expires. A renewal needs the new certificate attached and keeps the history.
* *Cash flow statement* (indirect method) for a period with a comparative period, in PDF, Excel and the management pack. It starts from the surplus, adds back non-cash items, shows working capital changes, investing and financing flows and the effect of exchange rates on cash, and ties to the movement in the cash accounts. Each balance sheet account's section is derived from its use and can be overridden.
* *Screens* for account reconciliations, the register, the cash flow statement, the compliance calendar, obligations and licences, and attachments on journals; three new management pack sections; UAT cases GOV-01 to GOV-06.

**Increment 23: Treasury and cash.**

* *Treasury rules table* (answer to question 10): release threshold, largest petty cash float, largest voucher, voucher approval threshold, cashier variance tolerance and the longest payment plan, kept as dated versions per company (and per facility where a facility may differ). One person proposes a value from a date, another approves it; approved versions never change and a later one takes over from its date. Payment plan rules are proposed and approved by credit control.
* *Two signatories above a threshold* (C3): a supplier or salary payment run above the release threshold (default 1,000,000 in base currency) is released only when a second, different signatory signs; at or below it, one signature is enough. Every signature is kept for good; run screens show who has signed and what is still needed.
* *Forecast snapshots and accuracy* (KPI 4.1): the 13-week forecast is frozen every Monday by the worker (a missed earlier week can be frozen from today's records). Accuracy compares each snapshot's forecast closing cash for its first week with the actual book cash at the end of that week, by week and by month; KPI 4.1 is now measured (15 KPIs computed).
* *Liquidity*: cash by account and currency, committed outflows over 13 weeks by category, runway in days, and runs approved but not yet released.
* *Petty cash*: imprest floats per facility held by a custodian, within the rules-table limit, funded from the bank on approval (DR petty cash, CR bank). Vouchers by the custodian, above the threshold approved by another person; replenishment prepared by one person and posted on another's approval (DR each expense, CR bank); a cash count sheet by note and coin, with differences explained.
* *Cashier drawers and tills*: CliniTrack sends `clinitrack.cashier_session.closed` with expected and counted totals per tender; patient receipts can carry `cashier_session_id`. FinTrack lists shortages and overages at the drawer and against its receipts, and per facility and day compares M-PESA and card receipts with the till and card statements.
* *Disbursement planning*: a weekly payment-priority list (statutory, salaries, doctors' fees, then suppliers; then oldest due date) against cash available, never skipping ahead; and a *payables meeting pack* of open match exceptions, invoices on hold or disputed, and goods received not invoiced.
* *Screens* under a new Treasury menu, four new management pack sections, UAT cases TR-01 to TR-06.

**Increment 22: Credit control.**

* *Credit accounts* for every payer (corporate, government, insurers): an assessment, credit limit and next review date proposed by one person and approved by another within their approval limit (document type `AR_CREDIT_LIMIT`). Contact name, email and postal address for letters.
* *Exposure and status*: exposure is the open balance plus unbilled work in progress (filled from CliniTrack in Increment 26), measured against the limit. Accounts are *active*, *on watch* (at 90% of the limit or 60 days overdue) or *suspended* (over the limit or 90 days overdue); thresholds are set per company by credit administrators. Each change is published as `fintrack.credit_status.changed` for CliniTrack (C7).
* *Escalation ladder*: statement at 30 days, reminders at 45 and 60, legal referral at 90, as an editable rules table. Each item gets each step once; payers with an active payment plan or an open promise to pay are paused. Letters are produced daily and a person emails them (Mailtrap) or prints them as a PDF batch; every dispatch is logged on the letter and in collections.
* *Letter wording*: four editable templates with placeholders; each change is a new version with a reason, kept for good, and only holders of the new `credit:admin` permission (Finance Controller, Credit control manager) can change it. No legal wording is supplied.
* *Payment plans*: up to 36 instalments for a payer or patient, never more than the open balance; approved by a second person within their limit (`AR_PAYMENT_PLAN`); kept, completed or broken worked out from cash allocated after approval.
* *Large write-offs need two different approvers* above a threshold (default 500,000 in base currency) (C6).
* *Screens* for accounts, letters, plans, wording and rules; a *credit review and suspension list* pack section for the weekly credit meeting. UAT cases CC-01 to CC-06.

**Increment 21: Finance operations KPI register.**

* *The 24 KPIs of the Financial Operations Framework* in 8 areas (billing, claims, credit control, treasury, accounting and reporting, tariffs, payroll, procurement), each with its formula, numerator, denominator, exclusions, frequency, default target and amber band, and the owner role named in the framework. 19 owner roles are added (credit control manager, treasury accountant, payroll manager and so on), plus *KPI owner* for people whose job role lives in CliniTrack or SupplyTrack.
* *14 KPIs measured from data FinTrack already holds*: billing errors, first-pass claims and claim rejections, debtor days, debt over 90 days, collection efficiency, bank reconciliations and supplier payments on time, close days, payroll accuracy, payroll on time, staff cost share, procurement cycle time and spend within budget. The other 10 show *Awaiting data* and say which app or increment will supply it.
* *Owners* named per KPI and facility from a date; the owner must hold the KPI's owner role. *Targets* with amber bands proposed by one person and approved by another; a facility target overrides the company one.
* *Results* live for the current period and frozen once a period has ended and its grace days have passed (daily 1, weekly 3, monthly and longer 10), keeping the records behind them; frozen results cannot be changed, even by the database owner. Results freeze only once an approved target applies.
* *Register and detail screens* with red/amber/green, trend, 24-period history and drill-down to the records; owners and targets screen; a pack section for PDF/Excel; people see the KPIs they own or whose module they can read. UAT cases FO-01 to FO-03.

**Increment 19: Fixed assets and depreciation.**

* *Asset register* by category (medical equipment, buildings, …), each with its own cost, accumulated depreciation and depreciation accounts, useful life and method (straight line, or reducing balance).
* *Capitalisation* from posted supplier invoice lines on asset accounts (never more than the line), from capital work in progress (never more than the account holds), or as opening balances from a previous system; one person capitalises, another approves and the capitalisation journal posts.
* *Monthly depreciation runs*: pro rata by days in the first month, catch-up of missed months, stops at the residual value; maker-checker with a stale check, posted at the period end by facility and category.
* *Transfers* between facilities move cost and depreciation in the ledger; *disposals* (sale or scrapping) are maker-checker and post the gain or loss, with nothing charged in the disposal month.
* *Register vs ledger* at any date, the register as a PDF/Excel report and pack section, and two new close checklist items: depreciation posted and register agrees with the ledger. UAT cases FA-01 to FA-05.

**Increment 18: Month-end close.**

* *Close checklist* per period: unposted journals, supplier invoices waiting, failed integration events, the four control accounts against their sub-ledgers, bank reconciliations, FX revaluation and the received-not-invoiced accrual, all measured live. A period can only be soft-closed or locked when every item passes or the Finance Controller has signed it off with a reason; a sign-off lapses if the figures change.
* *Received not invoiced*: goods and services received by the period end but not yet invoiced are accrued at the PO price (maker-checker), posted at the period end and reversed the next day, without double counting in the budget.
* *Income statement* (by facility, with the previous period) and *balance sheet* (with the previous month end), on screen, as PDF and Excel, and as management pack sections.
* New screens under *Month-end close*; payables now has a control-account reconciliation. UAT cases CL-01 to CL-04.

**Increment 17: Supplier prepayments, retention release and purchase returns.**

* *Prepayments*: AP raises a supplier deposit or mobilisation advance, optionally against a PO; a second person approves it (DR Supplier Advances / CR Trade Creditors) and it is paid through a normal payment run with withholding. Once paid it is applied to the supplier's invoices, so the advance is never paid twice; an approver can undo a wrong application.
* *Retention*: retention held on an invoice is released through a request and a different approver; the released amount becomes payable.
* *Purchase returns* from SupplyTrack lower the received quantity. If the goods were already invoiced, the invoice is held from payment until the supplier's credit note posts, or an approver closes the return.
* New screens: *Prepayments*, *Retention* and *Purchase returns*; supplier statements show applied advances. UAT cases AP-06 to AP-09.

**Increment 16: Foreign-currency budget commitments.**

* US-dollar and other foreign requisitions and purchase orders now use up budget in shillings at the approved rate for their date, fixed when booked, so budget versus actual, funds checks and over-budget flags include them.
* A commitment with no approved rate yet is flagged *No exchange rate* and left out until a covering rate is approved, when it converts automatically.
* The commitments screen shows each foreign commitment's shilling amount and rate. UAT case BG-04.

**Increment 15: Production deployment kit.**

* Hardened API and web images: non-root, read-only, no secrets in builds, one web image for every environment (the API on the same address under `/api`). The API image also runs the worker, migrations and a database integrity check.
* A release workflow that builds, scans and publishes the images for each version tag with an SBOM and provenance; every pull request builds the images and starts them the production way.
* Database roles: migrations as `fintrack_migrator`, the app as `fintrack_app` with data-only rights.
* A production Docker Compose stack for a single server: Caddy for HTTPS, PostgreSQL with continuous log archiving, Redis, migrations as a release step, and the integration endpoint kept off the public address. Every pull request starts it from the freshly built images.
* Backups: nightly dumps, weekly base backups with archived logs for point-in-time recovery, and a restore check that verifies migrations, the audit chain and journal balance. A server setup guide with firewall, cron and off-site copies.

**Increment 14: Users and roles administration.**

* *Users & access*: everyone with their roles, company or facility scope, last sign-in, open sessions and SynergyOne link, with search, a filter for disabled people and an access-review CSV.
* Adding a person gives no access. Role grants, removals and re-enabling are asked for by the System Administrator and approved by the Finance Controller on *Access approvals*; nobody can change their own access.
* Role conflicts (for example AP Officer with Treasury Officer) are flagged with the reason, need a written justification and are checked again at approval.
* Disabling a leaver, removing a role, ending sessions and unlinking SynergyOne take effect at once; FinTrack refuses any change that would leave nobody able to manage access.
* Every request and decision is in the audit trail. UAT cases AC-01 to AC-03.

**Password sign-in and the suite's shared sign-in page.**

* People sign in with SynergyOne ID or with a FinTrack username (or email) and password, on the same card layout as SupplyTrack.
* A password is given like any other access change: one person asks, another approves and passes on a temporary password that must be replaced at first sign-in. Five wrong attempts lock password sign-in for 15 minutes.
* `AUTH_PASSWORD_LOGIN=false` switches it off.

**Increment 13: SynergyOne sign-in.**

* Sign-in through SynergyOne Identity using OpenID Connect (authorization code with PKCE). FinTrack checks the provider's signed ID token and never handles passwords.
* The provider says who someone is; FinTrack's own users and roles decide what they may do. The first sign-in links the SynergyOne identity to the FinTrack user with the same email.
* FinTrack sessions of 8 hours that end at once on sign-out (which also signs out of SynergyOne), when a user is disabled, or when an administrator ends them.
* Every sign-in, refusal and sign-out is in the audit trail; sign-in attempts are rate limited.
* A local stand-in identity provider (`pnpm --filter @fintrack/api dev:idp`) for development, tests and CI, where the browser tests now sign in the real way.
* Plugging in the real provider is configuration only: `OIDC_ISSUER`, `OIDC_CLIENT_ID` and the redirect address registered at SynergyOne.

**Increment 12: Multi-currency and FX.**

* An exchange-rate register: daily rates entered or imported from the CBK indicative rates file, approved by a second person. Postings use the latest approved rate on or before their date, at most 7 days old, and are refused without one.
* Foreign-currency patient and insurer invoices, remittances, supplier invoices, payment runs, refunds and journals. Each keeps its booking rate; settling it at a different rate posts a realised exchange gain or loss.
* Conversions between bank accounts in different currencies, through an FX clearing account, with the dealing difference realised.
* Month-end revaluation of foreign-currency bank, debtor, creditor and unapplied balances at the closing rate, maker-checker, reversed automatically the next day.
* New screens: *Exchange rates* and *FX revaluation*; currency choices on remittances, payment runs, journals and transfers. KPIs, forecasts and the receivables headline stay in shillings, with foreign balances shown apart.
* 5 new UAT cases (FX-01 to FX-05) on a US-dollar insurer, supplier and bank account.

**Increment 11: UAT pack.**

* One command (`pnpm --filter @fintrack/api uat:build`) builds a demo hospital group with months of activity in every module. It uses the same signed events and API calls the real systems make.
* 46 step-by-step test scripts, one tester role per case; 11 of them check that something is refused.
* An Excel workbook for recording results and defects, with a summary and a sign-off sheet per area.
* Browser tests now cover a supplier payment run and remittance matching as well as journals, all run on the UAT company in CI.
* A concurrent settlement load test: 25 identical payments or allocations at once, exactly one wins.

**Increment 10: Go-live hardening & end-to-end tests.**

* The API sends security headers on every response and never lets financial or personal data be cached.
* Requests are rate limited per person, with a tighter limit on exports and downloads. Callers over the limit get 429 with Retry-After.
* Tokens must be signed with the pinned algorithm, come from the configured issuer and carry an expiry.
* The API refuses to start in production with a weak JWT secret or open CORS. Interactive API docs are off in production.
* The web app has a strict content security policy: its own origin and the API only.
* Browser end-to-end tests (Playwright) open every page as five roles and run a journal through maker-checker. CI runs them on every pull request against a fresh, seeded stack.
* New: an operations runbook.

**Increment 9: Data protection & go-live readiness.** Work for the Kenya Data Protection Act, 2019:

* Employee bank and M-PESA numbers are now encrypted inside stored PeopleTrack events too, and integration screens show them only as "encrypted".
* An append-only access log records every view, export and decryption of patient, employee and doctor data.
* Retention policies redact old raw events and delete old pack files and access-log rows. Financial records are only flagged for review. Legal holds pause retention, and a second person releases them.
* Data subject requests can be logged with deadlines and an export of everything held about the person.
* New: a DPIA input document, an acceptance-criteria traceability matrix and data protection screens.

**Increment 8: KPIs, reporting packs & cash forecast.** Scorecards for Debt Managers, Debt Officers, Claims Managers and Claims Officers built from a catalogue of 24 KPIs, each with its numerator, denominator, exclusions, attribution and SLA clock; targets and weights by role, facility and period that score only after a second person approves them; items still with the payer excluded so staff are not penalised for payer delays; officer portfolios and claim-submitter attribution; manual review, publishing by someone other than the preparer, and appeals with before/after history; PDF and Excel management packs built with the requester's access and fingerprinted, single-report exports, and daily/weekly/monthly schedules; a 13-week cash forecast; a claim-to-cash funnel by payer; performance and reporting screens.

**Page menus.** Long pages list their sections on the right under *On this page*; choosing one jumps to it, and the section being read is marked. On narrower screens the menu opens from a tab on the right edge, and anyone can hide the column. It is built from the card titles, so new pages get it without extra code.

**Numbered pages.** Long lists show 25, 50 or 100 rows at a time with page numbers and the total. Journals, the audit trail, the integration inbox, supplier and debtor invoices, claims, remittances, commitments and the access log are paged by the API (`take`, `skip`; at most 200 rows a request), so the oldest record can be reached. Each answers with `items` (`entries` for the access log) and `total`. Journals can be searched by number, description or source reference. Before this, the audit trail, inbox, claims, remittances and commitments answered with a plain array.

**Branding.** FinTrack carries the SynergyOne Application Suite identity: the FinTrack mark and Fin Magenta (#BE185D) with Corporate Navy and Suite Blue, Montserrat headings and Inter UI text (bundled locally), and a suite sign-in page with the SynergyOne and Synergy Informatics marks.

**Increment 7: Cash/bank & reconciliation.** A register of bank, M-PESA and cash accounts tied to GL bank accounts; statement import from bank CSV, M-PESA CSV and MT940 that must add up, may not overlap and is idempotent by file; reference, grouped (bulk payment) and amount/date matching rules plus manual matching; bank charges, interest and unidentified receipts recorded as maker-checker bank entries, with keyword rules that draft charges; transfers between own accounts; reconciliation statements (deposits in transit, unpresented payments, bank items not in the ledger) approved by a second person only at zero difference, freezing the matches they cover; refunds of unapplied AR cash (raise, approve, pay); cash position and an exception queue; cash & bank screens.

**Increment 6: Budgets & vote heads.** Vote heads mapped to GL expense and capital accounts; budgets per fiscal year with maker-checker approval and supplementary, virement and reduction revisions; SupplyTrack requisitions as pre-commitments and PO lines as commitments net of VAT, relieved on GRN for goods and on invoice for services, released when POs close or are cancelled; over-budget, unmapped and no-budget exceptions that never block SupplyTrack; a funds check; percentage, fixed, priority, manual, payer-restricted and service-line allocations of verified receipts (memo only, with claw-back of reversed receipts); budget vs commitment vs actual with drill-down by vote head; budget screens.

**Increment 5: Doctors' fees.** Doctors and effective-dated contracts under five fee models (retention with advance, 100% of collected, revenue share, guaranteed minimum, hybrid advance) with fee schedules and maker-checker approval; entitlements from payments actually matched to each CliniTrack fee line, synced hourly with signed deltas; pre-collection advances only within approved limits and line capacity, recovered from the first collections; guaranteed-minimum top-ups; settlement runs with withholding tax, failed and returned payments; fund statements, hospital exposure and a 2200/1310 reconciliation; doctors' fees screens.

**Increment 4: Payroll liabilities.** PeopleTrack payroll batches validated against control totals and a content hash, with replay protection and versioned corrections; finance approval posts expense, net salaries and each statutory and third-party liability once; salary pay runs by bank or M-PESA with three-person control, result files, failed and returned payments re-queued; statutory and third-party remittances with ageing; adjustment batches; payroll period locks; encrypted payee details; liability schedule and reconciliation; payroll screens.

**Increment 3: Receivables & claims.** CliniTrack invoices split into payer and patient shares with no double counting; credit notes; claims whose payer decision is tracked separately from settlement; payer remittances matched to invoice lines (many-to-many) through unapplied receipts; cashier payments; transfer of rejected amounts to patients; disputes, promises to pay and a collections worklist; doubtful-debt provision matrix and write-offs with maker-checker; debtor ageing, statements and an AR control reconciliation; receivables screens.

**Increment 2: Accounts payable.** SupplyTrack suppliers, POs, GRNs, supplier invoices and credit notes; 2/3-way matching with configurable tolerances and an exception queue; duplicate-invoice protection; AP posting with VAT and withholding; payment runs with maker-checker, partial settlement, bank/M-PESA result handling and returns; supplier ageing and statements; AP screens.

## Increment 1 (foundation)

* **Monorepo**: `apps/api` (NestJS 11, Prisma 6, PostgreSQL 16, BullMQ), `apps/web` (Next.js 15, Tailwind, TanStack Query, RHF + Zod, Recharts), `packages/shared`.
* **Core ledger**: companies, facilities, departments, chart of accounts with control accounts, account mappings, fiscal periods with soft-close/lock,
  journals with `DRAFT → VALIDATED → APPROVED → POSTED → REVERSED`, maker-checker, approval limits, reversal-only corrections.
* **Database-enforced controls**: triggers reject unbalanced postings (per currency and in base), edits/deletes of posted history, postings into closed periods, cross-company accounts, and any change to the audit log.
* **Integration**: signed, idempotent event inbox (`/api/v1/integration/events`), per-entity version control, retries and dead-letter queue, transactional outbox, upstream ↔ downstream traceability. First consumer: CliniTrack `clinitrack.invoice.finalized` → revenue/debtor journal.
* **Audit**: SHA-256 hash-chained, append-only audit log with `/api/v1/audit/verify`.
* **Security**: JWT with company/facility-scoped role grants and a permission matrix.
* **Ops**: Swagger at `/api/docs` (exported to `docs/openapi.json`), pino logs, Prometheus `/metrics`, health checks, Docker Compose, CI.
* **Web**: admin dashboard (light/dark, responsive) with dashboard, journals (list/new/detail with workflow actions), trial balance, periods, integration inbox and audit trail. All assets are local: no CDNs, web fonts or remote images.

## Docs

* [Architecture](docs/architecture.md) · [Finance intelligence](docs/finance-intelligence.md) · [ERD](docs/erd.md) · [Deployment](docs/deployment.md)
* **[Assumptions requiring finance sign-off](docs/assumptions.md)**
* **[UAT pack](docs/uat/README.md)** · [Operations runbook](docs/runbook.md) · [Data protection (DPIA inputs)](docs/data-protection.md) · [Acceptance criteria traceability](docs/acceptance.md)

## Quick start

```bash
cp .env.example .env
docker compose up -d postgres redis
pnpm install && pnpm --filter @fintrack/shared build
cd apps/api && npx prisma migrate deploy && npx prisma db seed   # prints dev JWTs
cd ../.. && pnpm dev:api   # and in other terminals: worker, pnpm dev:web
```

Open http://localhost:3000/settings, paste a token from the seed output, then browse.

## Tests

`pnpm --filter @fintrack/shared test && pnpm --filter @fintrack/api test` (needs a `fintrack_test` database; see docs/deployment.md).
Browser end-to-end tests: `pnpm --filter @fintrack/web exec playwright test` with the stack running (see docs/runbook.md §6).
