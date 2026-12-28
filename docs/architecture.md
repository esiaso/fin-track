# FinTrack architecture

FinTrack is the financial system of record for multi-facility hospitals in the SynergyOne Track family.
Source applications own operational workflows; FinTrack owns financial posting, settlement and reconciled balances.

| System | Owns | Sends to FinTrack |
|---|---|---|
| CliniTrack | Encounters, clinical billing, claims preparation | Finalised invoices, claim submissions/adjudications, receipts, credit notes |
| SupplyTrack | Suppliers, requisitions, POs, GRNs, returns | Approved supplier master, POs, GRNs/service acceptance, supplier invoices, debit/credit notes, payment requests |
| PeopleTrack | Employees, payroll calculation | Approved, signed, versioned payroll batches and statutory liabilities (no HR detail beyond what posting needs) |
| **FinTrack** | GL, sub-ledgers (AR, AP, payroll liabilities, doctor fund), cash/bank, budgets/vote heads, reconciliation, KPIs, reporting | Outbound events: journal posted, payment executed, settlement, remittance matched |

## Monorepo layout

```
apps/api        NestJS 11 + Prisma 6 (PostgreSQL 16), BullMQ (Redis 7), Swagger at /api/docs
apps/web        Next.js 15 App Router, Tailwind, shadcn-style UI, TanStack Query, RHF + Zod, Recharts
apps/intelligence Python 3.13 + FastAPI: anomaly rules and forecasts; stateless, no database access
packages/shared Decimal-safe money, status machines, event envelope schemas (Zod), RBAC matrix
docs/           Architecture, ERD, assumptions for finance sign-off, deployment, OpenAPI export
```

## Runtime components

```mermaid
flowchart LR
  CT[CliniTrack] -- signed events --> API
  ST[SupplyTrack] -- signed events --> API
  PT[PeopleTrack] -- signed events --> API
  UI[apps/web] -- JWT /api/v1 --> API
  API[(fintrack-api)] -- inbox rows --> PG[(PostgreSQL)]
  API -- job: inboxId --> R[(Redis / BullMQ)]
  R --> W[fintrack-worker]
  W -- process in tx --> PG
  W -- figures, opaque ids --> E[fintrack-intelligence]
  W -- outbox relay --> R2[(fintrack-outbound queue)]
  R2 --> CT & ST & PT
```

* **api**: stateless HTTP. Validates, authorises, writes to Postgres. Never posts integration events synchronously.
* **worker**: consumes the inbox queue, sweeps retry-due/stuck rows (DB is the source of truth, Redis only accelerates),
  relays the transactional outbox. Scale horizontally; all claims use `FOR UPDATE SKIP LOCKED`.

## Core financial invariants and where they are enforced

| Invariant | Service layer | Database |
|---|---|---|
| Posted journal balances per currency **and** in base currency, per company | `checkBalance()` before insert and before posting | `trg_journals_guard` re-checks on the transition to POSTED |
| Posted journals/lines are immutable; corrections are reversals | `JournalsService.reverse*` | `trg_journals_guard`, `trg_journal_lines_guard` reject UPDATE/DELETE |
| Posting only into OPEN periods, date inside period | `PeriodsService.assertOpen` (FOR SHARE lock) | trigger checks period status and dates |
| Lines use active, postable accounts of the same company | `createDraft` | `trg_journal_lines_guard` |
| Control accounts (AR/AP/payroll/doctor fund/bank) only via sub-ledgers | `allowControlAccounts` flag | – (sub-ledger reconciliation reports, Increment 3+) |
| Maker ≠ checker, approval limits | `approve`/`post` | – |
| Reruns never duplicate postings | `(company_id, idempotency_key)` lookup | unique index |
| Source event processed once | inbox `(source_system, event_id)` unique + `source_entity_versions` PK | unique indexes |
| Audit is tamper-evident | SHA-256 hash chain, `GET /audit/verify` | `trg_audit_log_append_only` (no UPDATE/DELETE/TRUNCATE) |

## Posting lifecycle

Journals: `DRAFT → VALIDATED → APPROVED → POSTED (→ REVERSED)`.
Sub-ledger documents (AP invoices, debtor invoices, payroll batches…) use
`DRAFT → VALIDATED → APPROVED → POSTED → PARTIALLY_SETTLED → SETTLED`, with `DISPUTED` / `ON_HOLD` carried in a separate
`controlState` so a hold never loses the posting status (see `packages/shared/src/statuses.ts`). `REVERSED` is terminal.

## Integration contract

Every inbound event uses the envelope in `packages/shared/src/events.ts`:
`source_system, event_type, source_entity_type, source_entity_id, event_id, source_version, occurred_at, facility_id, correlation_id, payload`.

* `POST /api/v1/integration/events` with headers `X-FinTrack-Timestamp` (unix s) and
  `X-FinTrack-Signature: v1=hex(HMAC-SHA256(secret_per_source, "<timestamp>.<raw body>"))`. ±300 s skew window.
* Response `202 ACCEPTED` (new) or `200 DUPLICATE` (same event_id, same content). Same event_id with different content → `409 EVENT_ID_REUSED`.
* Processing (worker): claim row → per-entity advisory lock → skip if this or a newer `source_version` was already processed
  → run handler → write postings, `posting_traces`, `source_entity_versions`, audit, outbox **in one transaction**.
* A higher `source_version` is a correction: the handler reverses prior postings of the entity and posts the new version.
* Failures: exponential backoff, `DEAD_LETTER` after `INBOX_MAX_ATTEMPTS` or immediately for non-retryable (schema/business) errors.
  `POST /integration/inbox/:id/replay` re-queues after the cause is fixed.
* Traceability: `GET /integration/trace?journalId=` (downstream → upstream) and `?inboxId=` (upstream → downstream).

## Accounts payable (Increment 2)

```mermaid
flowchart LR
  S[supplytrack.supplier.approved] --> SUP[(suppliers)]
  P[supplytrack.po.approved] --> PO[(purchase_orders + lines)]
  G[supplytrack.grn.accepted] -->|qty_received += under row lock| PO
  I[supplytrack.invoice.received] --> DUP{hard duplicate?}
  DUP -- yes --> DLQ[dead-letter, audit]
  DUP -- no --> M[matcher: 2/3-way + tolerances]
  M -- matched --> POST[approve + post: DR expense, DR VAT input / CR AP control]
  M -- issues --> EXQ[exception queue] -->|override with note| APPR[approve by another person] --> POST
  POST --> RUN[payment run: preparer → approver → treasury release]
  RUN -->|bank PAID| PAY[DR AP control / CR bank net / CR WHT payable]
  RUN -->|bank FAILED| REL[release scheduled amount]
  PAY -->|bank RETURNED| REV[reverse payment journal, reopen invoice]
```

* **One liability per valid invoice**: unique `(company, source_system, source_entity_id)` plus the hard-duplicate key `(company, supplier, normalised number, kind)`.
* **Matching** (`src/ap/matching.ts`) is a pure function; it only reports issues. Routing decides; nothing with an issue is ever posted without a human override and a second approver.
* **Over-settlement** is prevented three ways: payable = open − retention − amounts scheduled in live runs (checked with invoice rows locked `FOR UPDATE`), the settle step re-checks the open balance, and a DB `CHECK (amount_settled <= total)`.
* **Bank callbacks** are idempotent: repeating a result is a no-op, and the payment journal is keyed `AP_PAYMENT:<item id>`.
* **Reconciliation**: the AP control account always equals the sum of open payables (asserted in tests).
* Reports: supplier ageing (`/ap/ageing`), supplier statement (`/ap/suppliers/:id/statement`), due list (`/ap/due`).

## Receivables, claims & collections (Increment 3)

```mermaid
flowchart LR
  F[clinitrack.invoice.finalized] --> SPLIT[split each line: payer share + patient share]
  SPLIT --> REV[DR payer debtors + DR patient debtors / CR revenue]
  SPLIT --> ITEMS[(ar_items: one per line and party)]
  CN[clinitrack.invoice.credited] -->|≤ open| ITEMS
  CS[clinitrack.claim.submitted] --> CL[(claims + claim lines → items)]
  CA[clinitrack.claim.adjudicated] -->|approved / rejected per line, no posting| CL
  R[payer remittance + advice] --> UNAP[DR bank / CR unapplied receipts]
  PP[clinitrack.payment.received] --> UNAP
  UNAP --> MATCH[matcher: line-level, claim-approved, FIFO]
  MATCH -->|allocations| ALLOC[DR unapplied / CR debtors]
  ALLOC --> ITEMS
  MATCH -->|residue| UNAP
  CL -->|rejected| TR[transfer to patient: DR patient / CR payer]
  ITEMS --> COL[collections: worklist, promises, contact log]
  ITEMS --> PROV[provision matrix → DR bad debts / CR allowance]
  ITEMS --> WO[write-off, maker-checker → DR allowance / CR debtors]
```

* **No double counting.** Revenue is recognised once per invoice line. The line is split into receivable *items* by responsible party, and the payer and patient shares always add up to the line amount. Claims, remittances, credit notes, transfers and write-offs reference items and never re-state the receivable. The test suite checks after every scenario that each AR control account equals the open items behind it.
* **Claim status is separate from settlement.** A claim carries the payer's decision (approved, partially approved, rejected, queried and so on). Settlement is derived from the items (`UNSETTLED`, `PARTIALLY_SETTLED`, `SETTLED`). Claim events never post.
* **Remittance matching** (`src/ar/remittance-matching.ts`) is a pure, unit-tested function that works at invoice-line level and many-to-many: one remittance settles many invoices and lines, and one line can be settled by several remittances. It plans allocations only; the receipts service applies them with the items locked in id order and re-checks every amount.
* **Over-allocation** is blocked three ways: row locks (`ar_remittances` and `ar_items` `FOR UPDATE`, in deterministic order), re-validation against fresh balances inside the transaction, and DB `CHECK`s (`settled + credited + written_off + transferred ≤ amount`, `amount_allocated ≤ amount`, matched ≤ advised).
* **Two-step cash.** Receipts post to unapplied receipts (2400) and allocations move them to debtors, so unmatched cash is visible and the unapplied account reconciles to the sub-ledger.
* **Maker-checker.** Write-off requester ≠ approver; provision preparer ≠ approver; allocation reversal needs `ar:approve`; approval limits `AR_WRITE_OFF` / `AR_PROVISION`.
* **Reconciliation endpoint** `/ar/reconciliation` compares each AR control account and the unapplied account with the sub-ledger.
* Reports: debtor ageing (`/ar/ageing`, 6 buckets), debtor statements (`/ar/statement`), collections worklist, claims pipeline, provision matrix.
* CliniTrack events consumed: `clinitrack.invoice.finalized` (now with `payer_code`, `patient_ref`, per-line `patient_share`), `clinitrack.invoice.credited`, `clinitrack.claim.submitted` (a higher version is a resubmission), `clinitrack.claim.status_changed`, `clinitrack.claim.adjudicated`, `clinitrack.payment.received`.

### Treasury and cash (Increment 23)

```mermaid
flowchart LR
  PR[(tr_policy_rules: dated versions, DRAFT → APPROVED by another person)] --> RS[RulesService.value: facility, else company, else default]
  RS --> REL[ReleaseService.sign]
  APR[AP payment run / payroll pay run: execute or release] --> REL
  REL -->|first of two| RA[(tr_release_authorisations: append-only)]
  REL -->|enough signatures| BANK[instructions to the bank]
  CF[CashForecastService.build] -->|every Monday, worker| SN[(tr_forecast_snapshots: append-only)]
  SN --> ACC[SnapshotsService.accuracyRows] --> KPI[FOP KPI 4.1]
  GL[(journal lines on bank accounts)] -->|book cash at week end| ACC
  RS --> PC[PettyCashService] --> J[(journals: funding, replenishment)]
  CT[CliniTrack] -->|clinitrack.cashier_session.closed| CS[(tr_cashier_sessions + tenders)]
  CT -->|clinitrack.payment.received + cashier_session_id| REM[(ar_remittances)]
  CS --> CASH[CashierService: drawer, receipts, tills]
  REM --> CASH
  ST[(bank statement lines: M-PESA, card)] --> CASH
  CF --> DIS[DisbursementService: priority list, payables pack]
```

* `TreasuryCoreModule` is global and holds the rules and signatory services, so AP, payroll and credit read rules and sign releases without importing the treasury feature module (which itself imports cash and AP).
* The rule resolution, forecast accuracy formula, runway, variance classification, cashier event contract and payment ordering are pure and shared (`packages/shared/src/treasury.ts`, unit-tested).
* A release locks the run row first, so two signatories signing at once cannot both release it; a signatory can sign a run once (unique on run and signer). The threshold is compared with the run total at the approved rate on the payment date.
* Rule versions once decided, snapshots, release signatures and petty cash counts cannot be changed or deleted (trigger, `FT_TREASURY_HISTORY_IMMUTABLE`). Floats, vouchers and replenishments are changed under a row lock on the float.

### Credit control (Increment 22)

```mermaid
flowchart LR
  R[(ar_credit_reviews: DRAFT → APPROVED by another person)] --> A[(ar_credit_accounts: limit, review date, contact, status)]
  AR[(ar_items: open, days past due)] --> CS[CreditService.evaluateIn]
  WIP[unbilled WIP from CliniTrack, Increment 26] --> CS
  CS -->|status changed| OB[(outbox: fintrack.credit_status.changed)] --> CT[CliniTrack]
  RULES[(ar_dunning_rules)] --> LS[LettersService.runCompany: daily]
  AR --> LS
  TPL[(ar_letter_template_versions: append-only)] --> LS
  LS --> L[(ar_letters + ar_letter_items: one per item and step)]
  L -->|person sends| MAIL[MailerService: Mailtrap]
  L -->|person prints| PDF[PDF batch]
  P[(ar_payment_plans: DRAFT → ACTIVE → COMPLETED / BROKEN)] -->|active plan pauses| LS
```

* Status rules, the ladder step choice, placeholder rendering and plan state are pure and shared (`packages/shared/src/credit.ts`, unit-tested), as is the outbound event contract `CreditStatusChangedEvent`.
* `evaluateIn` locks the account row, so concurrent checks publish a status change once. The ladder runs under an advisory lock per company, and `ar_letter_items` is unique on (item, step), so an item can never get the same step twice.
* Template versions and letter items cannot be changed or deleted (trigger, `FT_LETTER_HISTORY_IMMUTABLE`); each letter keeps the version it was rendered from.
* Sending claims each letter by incrementing its attempts before calling the mail service; a failure is kept on the letter and retried on the next send.

### Finance operations KPI register (Increment 21)

```mermaid
flowchart LR
  CAT[FOP_CATALOGUE: 24 KPIs<br/>packages/shared/src/fop.ts] --> SVC[FopService]
  SVC -->|computed KPIs| M[FopMetricsService<br/>SQL over AR, claims, cash, AP, GL, payroll, budgets]
  M --> LIVE[live result + records]
  T[(fop_targets: DRAFT → APPROVED by another person)] --> SVC
  O[(fop_owners: effective-dated, owner role required)] --> SVC
  W[worker: start-up, then every 6 h] -->|period ended + grace days, target approved| FR[(fop_results: frozen, trigger-protected)]
  LIVE --> UI[register, detail, pack section FOP_KPIS]
  FR --> UI
```

* The catalogue, period keys (daily, ISO week, month, quarter, half-year), business-day arithmetic and red/amber/green are pure and shared (`packages/shared/src/fop.ts`, unit-tested). `FopMetricsService` (`src/fop/fop-metrics.service.ts`) measures the 14 KPIs FinTrack has data for; credit control reuses `KpiMetricsService.itemFacts`, the same receivable facts the Increment 8 scorecards use, and spend within budget reuses the budget figures.
* `fop_results` is unique per company, scope (`ALL` or a facility), KPI, frequency and period, written with `skipDuplicates`, so several workers can freeze at once. A trigger refuses any update or delete (`FT_FOP_RESULT_FROZEN`).
* Visibility: `fop:manage`, `fop:approve` and `audit:read` see every KPI; anyone else sees the KPIs they own and those whose module they can read (each KPI names that permission).

### Payer file uploads (Increment 20)

```mermaid
flowchart LR
  F[SHA / insurer file: CSV or .xlsx] --> P[parse: headings by name, typed values, other columns dropped]
  P --> D[(ar_payer_imports DRAFT + rows: OK / WARNING / ERROR, preview)]
  D -->|apply, another person, re-checked| C[claim decisions and status changes]
  D -->|apply| R[one remittance per payment reference → auto-match]
  C --> CL[(claims)]
  R --> UNAP[DR bank / CR unapplied, then allocations]
```

* Parsing is pure and shared (`packages/shared/src/payer-files.ts`, unit-tested): column aliases, status wording, value checks, template rows and the claim-level spread. `PayerImportsService` (`src/ar/payer-imports.service.ts`) previews on upload by running the real remittance matcher without locks (`ReceiptsService.planMatch`), and on apply re-plans under an advisory lock per payer and does everything in one transaction through `ClaimsService.decide` / `changeStatus` and `ReceiptsService.createRemittanceInTx`, the same code CliniTrack events and typed remittances use.
* A file with any row in error cannot be applied; warnings are skipped or left unapplied. A partial unique index keeps one live copy of a file per company and kind.


### Finance intelligence (Increment 28)

The worker runs each analysis (`apps/api/src/intelligence`): it reads in a `READ ONLY` transaction, compares control totals with the ledger, calls the Python engine on the private network, checks the answer with the pure functions in `packages/shared/src/intelligence.ts`, and stores findings and forecasts. The engine is a separate service because its work is statistical and written in Python; it gets no names and no database access, so a fault in it cannot reach the books. FinTrack works without it: with no `INTELLIGENCE_URL` the dashboard still shows ledger figures. The full description is in [finance-intelligence.md](finance-intelligence.md).

### Banking adapters (Increment 27)

```mermaid
flowchart LR
  RUN[Released AP or salary run] -->|POST /banking/send| BS[BankingService]
  BS -->|bk_transfers SUBMITTED| AD{BankAdapter}
  AD --> EQ[EquityStubAdapter]
  AD --> DJ[DarajaAdapter: OAuth, B2C, C2B register]
  EQ -->|status poll: worker or Check payments now| BS
  DJ -.->|ResultURL / QueueTimeOutURL callbacks| CB[/banking/daraja/:token/.../]
  CB --> BS
  BS -->|applyPending| AP[PaymentsService.applyBankResult]
  BS -->|applyPending| PR[PayRunsService.applyBankResults]
  EQ -->|statement| ST[StatementsService.import JSON]
  DJ -.->|C2B confirmation| C2B[(bk_mpesa_c2b)]
  C2B -->|M-PESA code = payment reference| RM[(ar_remittances)]
```

* The adapter interface is the seam for the real Equity link: `submit` (instruction in, provider reference out, or a clear refusal, or *unknown*), `status`, `statement` and `registerCollections`. Destinations are decrypted only to build the instruction and are never stored; the transfer keeps a masked payee.
* Sending writes the transfers in one transaction (locking the run), then calls the provider outside it, five at a time. Results are applied in their own transactions with `FOR UPDATE SKIP LOCKED`, so a callback, a poll and the worker sweep never apply a result twice.

### Data feeds (Increment 26)

```mermaid
flowchart LR
  CT[CliniTrack] -->|clinitrack.billing.daily_summary| BF[BillingFeedService.ingest]
  BF --> DS[(bl_day_summaries)]
  BF -->|latest day only| UB[(bl_unbilled_items OPEN / CLEARED + root cause)]
  CT -->|invoice: clinical_signoff_at, finalized_at| INV[(ar_invoices)]
  CT -->|claim: discharge_at, dispatched_at| CL[(ar_claims)]
  CT -->|adjudication: rejection_category| CLL[(ar_claim_lines)]
  PT[PeopleTrack] -->|payroll: salary_date, correction_value| PB[(pr_batches)]
  ST[SupplyTrack] -->|supplytrack.stock_out.monthly| SO[(sc_stock_out_summaries)]
  PY[(ar_payers.submission_window_days)] --> TB[TimeBarService.worklist]
  INV --> TB
  DS --> K11[KPI 1.1]
  INV --> K13[KPI 1.3]
  CL --> K21[KPI 2.1]
  CLL --> K63[KPI 6.3]
  PB --> K7[KPIs 7.1, 7.2]
  SO --> K83[KPI 8.3]
```

* FinTrack defines the contracts (`packages/shared/src/feeds.ts`, new optional fields in `events.ts`); the apps own sending them. Pure helpers (completeness, ageing, time bar, elapsed hours) are shared and unit-tested.
* The daily summary is a snapshot: only the latest day stored for a facility opens and clears unbilled items, so a late copy of an earlier day cannot reopen what was billed since. A day, a stock-out month and a cashier session all keep the version they came from and ignore older versions.
* Nothing here posts to the ledger: the feeds are measurement only.

### Tariff governance (Increment 25)

```mermaid
flowchart LR
  CT[CliniTrack] -->|clinitrack.service.upserted| SVC[(trf_services + trf_package_components)]
  IMP[CSV / Excel import] --> SVC
  IC[(trf_item_costs: versions)] --> CR
  SR[(trf_staff_rates: proposed → approved by another)] --> CR
  CR[(trf_change_requests DRAFT → SUBMITTED) + lines + costs] -->|TariffChangesService.decide| AP[(trf_approvals: one per member)]
  CT -->|prices.updated: each changed item with all its prices| MIR[PricesUpdatedHandler]
  MIR --> SVC
  MIR --> PR[(trf_prices: immutable, effective-dated)]
  AP -->|last required approval| SEND[TariffSyncService: prices.changed → CliniTrack]
  SEND -->|accepted| PR
  SEND -->|refused: reason on the request| CR
  CT -->|clinitrack.invoice.finalized with service_code, quantity, unit_price| AR[ReceivablesService.ingestInvoice]
  AR --> PC[PriceCheckService.check]
  PR --> PC
  PC --> EX[(trf_price_exceptions)]
  SCH[(trf_review_schedules)] -->|worker sweep| RV[(trf_reviews)]
  PR --> K61[KPI 6.1]
  RV --> K62[KPI 6.2]
  EX --> K63[KPI 6.3]
```

* Price resolution, margin, review dates and states, the price check and coverage are pure and shared (`packages/shared/src/tariff.ts`, unit-tested).
* The price check runs inside the invoice ingestion transaction, so an invoice is never posted without its check; it only writes exceptions and never changes the invoice or the ledger.
* Approval locks the request row (`FOR UPDATE`) so two members approving at once cannot both be "last"; prices, the outbox event and the status change commit together. With CliniTrack connected, the request is left `PENDING` instead and the prices commit when CliniTrack accepts them; the message id is the request's, so a resend after a timeout is applied once.
* CliniTrack owns the price list. A `prices.updated` message adds a version only where CliniTrack's price differs from the one in force here, on that day or a later start date, so FinTrack's own accepted change coming back adds nothing. A price CliniTrack no longer lists gets a version marked `ended`. Each service keeps the time of the last message (`prices_as_of`), so messages processed out of order cannot bring an old price back.
* Database guards (`FT_TARIFF_HISTORY_IMMUTABLE`): prices, approvals and item costs are append-only; a decided staff rate cannot change; a decided request cannot change except setting its publication time once and, until CliniTrack accepts it, CliniTrack's answer; lines and costs change only while the request is a draft; a completed review cannot change or be deleted.

### Reconciliation and reporting governance (Increment 24)

```mermaid
flowchart LR
  REG[(gl_recon_accounts: preparer ≠ reviewer, frequency)] --> RS[ReconService.periodRows]
  GL[(posted journal lines at period end)] --> RS
  CB[(approved bank reconciliation at period end)] -->|support + items| START[ReconService.start]
  SUB[AR / AP / payroll / doctors / statutory sub-ledger checks] -->|support| START
  START --> REC[(gl_reconciliations DRAFT → PREPARED → REVIEWED + gl_recon_items)]
  RS --> CL[Close checklist item 13 BS_RECONCILIATIONS]
  RS --> K52[FOP KPI 5.2]
  DOC[DocumentsService: SHA-256 on upload and download] --> ST[StorageService: MinIO / S3, local in development]
  DOC --> DF[(doc_files: never deleted)]
  J[JournalsService validate / approve, MANUAL above JOURNAL_ATTACHMENT_ABOVE] -->|needs a live document| DOC
  OB[(cmp_obligations)] -->|items a year ahead, worker sweep| DI[(cmp_due_items)]
  DI -->|submit: reference + document| K53[FOP KPI 5.3]
  LIC[(cmp_licences)] -->|sweep: reminder once per stage| MAIL[MailerService]
  CFS[StatementsService.cashFlow: indirect method] --> PACK[PDF / Excel / packs]
```

* The reconciliation states, frequencies, unexplained difference, bank items, document types and retention, obligation occurrences (including instalment tax), due states, on-time rate, licence states and the indirect cash flow build are pure and shared (`packages/shared/src/governance.ts`, unit-tested).
* Reconciliation state is computed when read: REVIEWED becomes STALE if the ledger balance at the period end no longer equals the one stored at preparation, so a late posting reopens the question without a background job.
* Database guards: `doc_files` rows cannot be deleted and only the removal fields can be set, once (`FT_DOCUMENT_IMMUTABLE`); a reviewed reconciliation and its items cannot change except by reopening (`FT_RECONCILIATION_FROZEN`); a recorded submission and licence renewal history cannot change (`FT_SUBMISSION_RECORDED`); preparer ≠ reviewer is a CHECK.
* Objects are written once under `company/entity/id/uuid-name`, never overwritten (the local driver opens with `wx`); the hash is stored before any download can happen, and a mismatch on download returns 409 `DOCUMENT_TAMPERED` and writes `DOCUMENT_INTEGRITY_FAILED` to the audit trail.
## Payroll liabilities (Increment 4)

```mermaid
flowchart LR
  PT[peopletrack.payroll.approved] --> V{validate: arithmetic, control totals,<br/>content hash, replay, period lock}
  V -->|ok| VB[batch VALIDATED]
  V -->|mismatch| DL[dead letter]
  VB -->|finance approves| J[DR expense + employer cost<br/>CR net salaries + statutory/third-party payables]
  J --> L[liabilities per creditor, due 9th]
  J --> NP[net pay per employee]
  NP --> RUN[pay run: prepare, approve, release]
  RUN -->|bank / M-PESA results| PAY[DR net salaries / CR bank]
  RUN -->|failed / returned| NP
  L --> REM[remittance: prepare, approve, pay]
  REM --> CLR[DR statutory payable / CR bank]
```

* **Expense once, liabilities separated.** One journal per batch version, posted on finance approval. Net salaries payable, each statutory body (PAYE, NSSF, SHIF, housing levy) and each third party (SACCO, HELB) sit in their own liability accounts, so remittance ageing and the GL agree.
* **Replay protection in three layers**: the inbox ignores repeated source versions; the service refuses identical content for the same period under a new batch id and a second regular payroll for a facility and period; partial unique indexes back both up.
* **Corrections**: new versions reverse and repost only while nothing has been paid; afterwards ADJUSTMENT batches carry the difference (negative amounts allowed and set off against open liabilities).
* **Payments**: pay runs follow prepare, approve, release with three different people; results are posted per result file and are idempotent. Statutory remittances schedule amounts against liabilities at preparation so two remittances can never pay the same amount.
* **Reconciliation**: net salaries payable and every payroll liability account are compared with the sub-ledger (`GET /payroll/reconciliation`).
* PeopleTrack events consumed: `peopletrack.payroll.approved`, `peopletrack.payee.updated`. Events published: `fintrack.payroll_batch.posted`, `fintrack.payroll_batch.rejected`, `fintrack.payroll_run.released`, `fintrack.payroll_pay.settled`, `fintrack.payroll_remittance.paid` (no account numbers in any of them).

## Doctors' professional fees (Increment 5)

```mermaid
flowchart LR
  INV[CliniTrack invoice lines<br/>with doctor_ref] --> FL[fee lines + effective-dated contract]
  REM[payments matched to the line<br/>ar_items.amount_settled] --> SYNC
  FL --> SYNC{entitlement sync<br/>hourly / on demand}
  SYNC -->|share x collected delta| ACC[DR 5100 fees / CR 2200 fund]
  ADV[advance: request, approve, pay] -->|DR 1310 / CR bank + WHT| EXP[hospital exposure]
  SYNC -->|first collections after advance| REC[DR 2200 / CR 1310]
  RUN[settlement run: prepare, approve, results] -->|guarantee shortfall| TOP[DR 1310 or 5100 / CR 2200]
  RUN -->|paid| PAY[DR 2200 / CR bank net + CR WHT]
```

* **Five models, one engine.** Every contract reduces to a doctor share (with an optional fee schedule by service line), an advance percentage and an optional guarantee. `lineTargets` and `guaranteeRecovery` in `@fintrack/shared` compute accrual, recovery, exposure and advance capacity from the line's billed, collected and written-off amounts.
* **Five figures kept apart**: earned (memo, share × billed), payable (fund balance, account 2200), eligible (positive fund balance plus advance headroom), disbursed (cash and WHT), exposure (unrecovered advances and top-ups, account 1310).
* **Deltas, not recomputation.** Each sync compares targets with what was already posted and posts the signed difference in one journal (`DOCFEE_SYNC:<id>`), with a fund movement per line so statements tie to the GL.
* **Concurrency.** Sync, advance approval and payment, settlement approval and results take a per-company advisory lock, so capacities and balances are always computed on committed figures; a partial unique index allows one settlement run in preparation per company and one guarantee top-up per doctor and month.
* **Reconciliation**: `GET /doctors/reconciliation` compares 2200 with the sum of fund movements and 1310 with unrecovered advances and top-ups.

## Budgets & vote heads (Increment 6)

```mermaid
flowchart LR
  PR[supplytrack.requisition.approved] -->|pre-commitment| CM[(bg_commitments<br/>+ signed entries)]
  PO[supplytrack.po.approved<br/>amend / close / cancel] -->|commit net of VAT,<br/>convert requisition| CM
  GRN[supplytrack.grn.accepted] -->|goods: relieve, received-not-invoiced| CM
  AP[AP invoice posted] -->|services: relieve; goods: clear RNI| CM
  GL[(posted journals:<br/>AP, payroll, doctors, manual)] -->|account -> vote head map| ACT[actual]
  REC[cash matched to invoice lines<br/>ar_allocations] --> RUN[allocation run: restricted, fixed / priority, percentage, manual]
  RUN -->|memo, no journal| ALLOC[allocated]
  BUD[budget + revisions<br/>maker-checker] --> POS{budget vs commitment vs actual}
  CM --> POS
  ACT --> POS
  ALLOC --> POS
```

* **Deterministic commitments.** `CommitmentsService.refreshPo` recomputes every line of a PO from the PO, its GOODS receipts and its posted invoices and credit notes (`poLineCommitment` in `@fintrack/shared`), then writes one signed entry per changed component (COMMIT, AMEND, RELIEVE, RELEASE, CONVERT). It runs inside the PO, GRN and AP-posting transactions, so replays, amendments and out-of-order events converge on the same figures. `POST /budgets/commitments/rebuild` backfills existing POs at go-live.
* **One map for both sides.** PO line expense key → `account_mappings` → GL account → `bg_vote_head_accounts` → vote head. Actuals use the same account map on journal lines, so encumbrance and spend always meet on one vote head.
* **Allocation engine.** `allocateReceipts` in `@fintrack/shared` works on slices of matched cash (facility × payer × service line) and records which slice fed each vote head, which is what makes proportional claw-backs possible.
* **Concurrency.** Budget and revision approval, commitment refresh and allocation runs take a per-company advisory lock (`budgets:<company>`); partial unique indexes allow one live budget per year and one allocation run in preparation per company; `bg_allocation_sources (ar_allocation_id, kind)` is unique, so a receipt is never earmarked twice.
* **Reports**: `GET /budgets/:id/position` (per vote head: original, revisions, current, pre-committed, committed, received-not-invoiced, actual, available, utilisation, allocated, plus unmapped GL expense, unassigned commitments and GL bank cash shown separately) and `GET /budgets/:id/vote-heads/:voteHeadId` (drill-down to revisions, commitments, GL lines and allocations).

## Cash, bank & reconciliation (Increment 7)

```mermaid
flowchart LR
  FILE[bank CSV / M-PESA CSV / MT940] -->|parse, must add up,<br/>no overlap, hash idempotent| ST[(cb_statements<br/>+ lines)]
  GL[(posted journal lines<br/>on BANK GL accounts)] --> MATCH
  ST --> MATCH{matching<br/>REFERENCE / GROUP auto<br/>AMOUNT_DATE proposed<br/>manual}
  MATCH --> M[(cb_matches + items)]
  ST -->|charges, interest,<br/>unidentified| BE[bank entry<br/>maker-checker] -->|posts, then matches| M
  TR[transfer between own accounts<br/>maker-checker] -->|posts DR to / CR from| GL
  RF[AR refund<br/>raise, approve, pay] -->|PAID: DR unapplied / CR bank| GL
  M --> REC[reconciliation statement<br/>difference must be 0] -->|approve by second person| FREEZE[matches up to as-of date frozen]
```

* **Pure engine.** Parsing (`parseStatement`, `completeStatement`), matching (`proposeMatches`) and the reconciliation figures (`reconciliationFigures`) live in `@fintrack/shared` (`bank.ts`) and are unit-tested without a database. The API feeds them the statement lines and the open GL lines (`glItems`) and writes the results.
* **Matches are records, not flags.** `cb_matches` + `cb_match_items` link statement lines and journal lines (1:1, 1:N, N:1, N:M). Partial unique indexes allow one live match per statement line and per journal line, and a CHECK requires confirmed matches to balance (except OPENING clearance). A match's cleared date is its latest item date.
* **Reconciliation** computes the statement both ways at a statement end date, stores the figures and an item snapshot, and on approval recomputes and refuses (`RECON_STALE`) if anything moved. Approval freezes every match cleared on or before the as-of date (`PERIOD_RECONCILED`); one approved reconciliation per account and date, one awaiting approval per account.
* **Postings** use the same journal service as every other sub-ledger with idempotency keys `CASH_BANK_ENTRY:<id>`, `CASH_TRANSFER:<id>` and `AR_REFUND:<id>`. Bank GL accounts stay control accounts: only these flows and the AP/AR/payroll/doctor sub-ledgers post to them.
* **Concurrency.** Import, matching, bank entries and reconciliation take a per-account advisory lock (`cash:<bankAccountId>`); transfers and refunds lock their own rows and the receipt `FOR UPDATE`.
* **Reports**: `GET /cash/position` (book vs latest statement per account, reconciled-to date, open items) and `GET /cash/exceptions` (the exception queue).

## KPIs, reporting packs & cash forecast (Increment 8)

```mermaid
flowchart LR
  CAT[KPI catalogue<br/>@fintrack/shared] --> TS[target set<br/>DRAFT then APPROVED by second person]
  TS --> GEN[generate scorecards<br/>team + per officer]
  AR[(AR items, claims,<br/>remittances, activities)] --> MET[metrics<br/>payer-delay exclusion,<br/>attribution] --> GEN
  GEN --> SC[(kpi_scorecards + lines)] -->|manual scores| REV[review] -->|publisher not preparer or subject| PUB[PUBLISHED] --> APL[appeal within 14 days<br/>decided by approver] -->|accepted: rescore| SC
  SRC[sections registry<br/>12 sections, permission each] --> PACK[pack builder<br/>requester's access]
  PACK --> PDF[PDF pdfkit] & XLS[Excel exceljs] --> RUN[(report_runs<br/>sha256 + outbox event)]
  SCH[(report_schedules)] -->|worker sweep 60s<br/>FOR UPDATE SKIP LOCKED| PACK
```

* **Pure scoring.** The catalogue, scoring, rating and weight re-basing (`kpi.ts`), forecast bucketing (`forecast.ts`) and schedule time-zone arithmetic (`reports.ts`) live in `@fintrack/shared` and are unit-tested without a database.
* **Controls in the database.** One approved target set per scope (partial unique index), one live scorecard per subject and period, one open appeal per line, and CHECKs that a published card's publisher differs from its preparer and a decided appeal's decider differs from its raiser.
* **Packs** are assembled from the same services the screens use, so a section shows exactly what its owner could see on screen. Downloads set `X-Content-SHA256`.
* **Schedules.** The worker claims due schedules with `FOR UPDATE SKIP LOCKED`, advances `next_run_at`, rebuilds the owner's permissions from `role_assignments`, and relies on a unique (schedule, as-of, format) index so a slot never runs twice even if two workers race.
* **Cash forecast** (`GET /cash/forecast`) combines AR, claims, AP, payroll, statutory, doctor funds, refunds and manual items (`cb_forecast_items`) into weekly buckets with opening and closing balances and the assumptions used.
* **Reports**: `GET /kpis/scorecards/:id` (lines with evidence, history, appeals), `GET /reports/claim-to-cash`, `POST /reports/packs/run`, `GET /reports/export`, `GET /reports/runs/:id/download`, `GET/POST/PATCH /reports/schedules`.

## Data protection (Increment 9)

```mermaid
flowchart LR
  EV[CliniTrack / PeopleTrack event] -->|payee numbers sealed<br/>AES-256-GCM| INB[(inbox_events)]
  INB -->|opened in memory| H[handlers] --> SL[(sub-ledgers)]
  INB -->|shown as encrypted| ADM[integration screens]
  R[reads of patient, employee,<br/>doctor data; decryption; exports] --> AL[(access_log<br/>append-only, DB time)]
  W[worker: daily retention] -->|redact / purge / count| INB & RR[(report_runs files)] & AL
  HOLD[(legal holds<br/>two-person release)] -. suspends .-> W
  DSR[data subject request] -->|export what is held, logged| AL
```

* **Sealing.** `sealPayload` encrypts payee numbers in each event before it is stored, and `openPayload` restores them only inside `InboxService.process`. The list and trace endpoints return `maskPayload` output. The payload hash is taken over the event as received, so duplicate detection is unchanged.
* **Access log.** `logAccess` writes inside the business transaction where there is one, so a decryption and its log entry commit together. A failed write fails the request. A trigger sets `occurred_at`, refuses updates and allows deletes only for rows older than a year.
* **Retention.** `PrivacyService` applies each class in its own transaction under an advisory lock, honouring legal holds for a class or company. It only redacts events that are finished (`PROCESSED`, `IGNORED_DUPLICATE`), never ones that may be retried. A purged pack keeps its SHA-256, and its download returns 410 `REPORT_PURGED`. Every run is stored in `dp_retention_runs` and, unless it is a preview, written to the audit chain.
* **Requests** collect everything held for a reference across AR, payroll and doctors. Ciphertext is excluded and payee numbers are masked.

## Concurrency

* Read Committed + explicit locks. Journal state changes `SELECT … FOR UPDATE` the journal row.
* Postings take `FOR SHARE` on the period; period close/lock takes `FOR UPDATE`, so closing waits for in-flight postings.
* Journal numbers come from `document_sequences` via `UPDATE … RETURNING` (row lock, gap-free within committed transactions).
* Settlement locks the open item rows (`ap_invoices`, `ar_items`, `pr_lines`, `pr_liabilities`); the doctor sub-ledger and budgets each serialise on a per-company advisory lock, cash on a per-bank-account one, and the paying document (`ar_remittances`, `pr_pay_runs`, `pr_remittances`) `FOR UPDATE` in a deterministic order, so concurrent settlements serialise without deadlocks and cannot over-settle.

## Security

* JWT bearer (SynergyOne IdP; HS256 in dev) with role grants scoped by company and facility (`RoleAssignment`).
* Route permissions via `@RequirePermissions`; data scope via `assertScope(user, perm, companyId, facilityId)`.
* Integration endpoint authenticated by per-source HMAC; production should add mTLS / private networking at the gateway.
* Logs redact bodies and auth headers. Patient identifiers are not sent to the GL; debtor references are opaque refs.
  The AR sub-ledger stores only CliniTrack's pseudonymous `patient_ref` and redacted member references, so it holds no patient PII.
  Payroll payment destinations are encrypted at rest (including inside stored integration events) (AES-256-GCM, `PII_ENCRYPTION_KEY` from KMS; the API and worker refuse to start in production without it), shown masked, and decrypted only for the treasury user releasing a pay run, with an audit entry.

## Observability

* Structured JSON logs (pino) with request/correlation id (`X-Correlation-Id` honoured).
* Prometheus `/metrics`: HTTP latency histogram, inbox outcomes, Node runtime metrics.
* `/health/live`, `/health/ready` (DB + inbox failure backlog).
* Suggested alerts: DEAD_LETTER count > 0, outbox PENDING age > 5 min, audit `verify` not ok, p95 latency.

## Delivery increments

1. **Foundation & core ledger** (this increment): monorepo, schema, GL posting, periods, inbox/outbox, audit, RBAC, CliniTrack invoice consumer, tests, Compose.
2. **Accounts payable** (delivered in Increment 2): suppliers, PO/GRN/invoice ingestion, 2/3-way match with tolerances and exception queues, duplicate-invoice fingerprints, credit notes, withholding/retention, payment runs, partial settlement, supplier statements.
3. **Receivables & claims** (delivered in Increment 3): payer and patient debtors with no double counting, claims status vs settlement status, remittance matching at invoice-line level (many-to-many), patient payments, credit notes, transfers of rejected amounts, disputes, promises, provisions, write-offs, ageing and statements.
4. **Payroll liabilities** (delivered in Increment 4): signed versioned batches, expense/liability split, pay runs (bank/M-PESA), statutory remittances, replay protection, period locks, adjustments, liability schedule and statutory ageing.
5. **Doctors' fees** (delivered in Increment 5): effective-dated contracts, five fee models, collection-backed entitlements, advances within approved limits, guaranteed minimums, settlement runs with WHT, fund statements, exposure and reconciliation.
6. **Budgets & vote heads** (delivered in Increment 6): vote heads mapped to GL accounts, maker-checker budgets and revisions, requisition and PO commitments relieved on GRN or invoice, allocations of verified receipts, budget vs commitment vs actual with drill-down.
7. **Cash/bank & reconciliation** (delivered in Increment 7): bank/M-PESA/cash register, CSV, M-PESA and MT940 statement import, rule-based and manual matching, bank entries and transfers with maker-checker, reconciliation statements with sign-off, refunds of unapplied cash, cash position and exception queue.
8. **KPIs, reporting packs & cash forecast** (delivered in Increment 8): KPI scorecards for debt and claims managers and officers with approved targets, payer-delay exclusion, attribution, review, publish and appeals; PDF/Excel management packs and schedules; 13-week cash forecast; claim-to-cash funnel; full UI.
9. **Data protection & go-live readiness** (delivered in Increment 9): payee numbers sealed inside stored events, personal-data access log, retention with legal holds, data subject requests, DPIA inputs ([data-protection.md](data-protection.md)) and an acceptance-criteria traceability matrix ([acceptance.md](acceptance.md)).
