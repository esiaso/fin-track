# Assumptions requiring finance-team sign-off

Each item is implemented as the default described here and is configurable or replaceable. Please mark **Agree / Change** with the owner and date.
Items marked *(Inc N)* apply to a later increment but are listed now so policy can be settled before build.

## Ledger and posting

| ID | Assumption | Default implemented | Sign-off |
|---|---|---|---|
| A-GL-01 | Each journal belongs to exactly one company (legal entity). Inter-company is two journals via due-to/due-from accounts. | Enforced | |
| A-GL-02 | A journal must balance **per transaction currency** and in base currency. FX postings use a clearing account per currency rather than mixed-currency lines. | Enforced in service + DB trigger | |
| A-GL-03 | Base currency is KES for all Kenyan entities; amounts stored at 4 dp, presented/paid at currency minor units with banker's rounding. | Implemented | |
| A-GL-04 | Corrections to posted journals are by full reversal plus a new journal; no partial reversal of individual lines. | Implemented | |
| A-GL-05 | Reversal date defaults to the original date if that period is still OPEN, otherwise today. | Implemented | |
| A-GL-06 | Control accounts (AR, AP, payroll, statutory, doctor fund, bank, suspense, FX clearing) cannot receive manual journals. | Implemented | |
| A-GL-07 | Journal numbers are sequential per company (`JV-00000001`), assigned at posting, not at draft. | Implemented | |

## Approvals and controls

| ID | Assumption | Default | Sign-off |
|---|---|---|---|
| A-SEC-01 | Role/permission matrix in `packages/shared/src/permissions.ts` (e.g. Accountant creates, Chief Accountant approves/posts, Finance Controller manages periods and reversals). | Proposed | |
| A-SEC-02 | Maker cannot approve or post their own journal. Approver may also post. | Enforced | |
| A-SEC-03 | If no approval limits are configured for a company, role permission alone authorises approval. Once any JOURNAL limit exists, approver must hold a role with limit ≥ journal total (base currency). | Implemented | |
| A-SEC-04 | Reversals require `journal:reverse` (Finance Controller / Chief Accountant) and post immediately without a second approval. | Implemented | |
| A-POST-01 | Integration postings (CliniTrack/SupplyTrack/PeopleTrack) are system-approved because approval already happened upstream; FinTrack still validates balance, period and mappings. AP invoices with match exceptions will **not** auto-post *(Inc 2)*. | Implemented | |

## Periods

| ID | Assumption | Default | Sign-off |
|---|---|---|---|
| A-PER-01 | Monthly fiscal periods, calendar year. (Confirm fiscal year: July–June is common for public entities.) | Seeded Jan–Dec 2026 | |
| A-PER-02 | `SOFT_CLOSED` can be reopened by Finance Controller with a recorded reason; `LOCKED` is final (post adjustments into the next open period). | Implemented | |
| A-PER-03 | A period cannot be LOCKED while it holds unposted (draft/validated/approved) journals. | Implemented | |
| A-PER-04 | Integration events dated in a closed period fail and retry, then dead-letter for finance to decide (reopen or re-date). Alternative: auto-post to the first open period. | Fail + retry | |

## Integration

| ID | Assumption | Default | Sign-off |
|---|---|---|---|
| A-INT-01 | A higher `source_version` of the same source entity supersedes earlier versions (reverse + repost). Older versions arriving late are ignored. | Implemented | |
| A-INT-02 | CliniTrack invoice finalisation recognises revenue (DR debtor control by debtor type, CR revenue by service mapping). Confirm revenue is recognised at invoice finalisation, not at claim adjudication. | Implemented | |
| A-INT-03 | Account mappings: `AR_CONTROL:<debtor_type>` and `REVENUE:<service mapping key>` per company. Missing mapping → retry then dead-letter. | Implemented | |
| A-FX-01 | Foreign-currency source documents are rejected until an approved FX-rate source (CBK daily rate?) is configured. | Rejected (non-retryable) | |

## Accounts payable (Increment 2)

| ID | Assumption | Default implemented | Sign-off |
|---|---|---|---|
| A-AP-01 | Match tolerances per company (`ap_tolerances`): quantity 0%; unit price within 2% **and** line variance ≤ KES 500 (the stricter wins); tax ±KES 1 per line; header arithmetic exact; currency must equal PO currency. | Implemented, configurable | |
| A-AP-02 | Hard duplicate = same company + supplier + normalised invoice number (case, spaces, punctuation and leading zeros ignored) + document kind → rejected to dead-letter, never posted. Soft duplicate = same supplier + invoice date + gross + currency with a different number → accepted into the exception queue. | Implemented | |
| A-AP-03 | VAT is recognised as input VAT at invoice posting. Withholding tax is computed from the supplier's rate × invoice subtotal and recognised at payment (CR WHT payable), pro-rata for partial payments with the final payment taking the remainder. | Implemented | |
| A-AP-04 | Expense is recognised at invoice posting (DR expense mapping from the invoice line or PO line, default `AP_EXPENSE:DEFAULT`). No GRNI accrual at goods receipt yet; month-end accrual of received-not-invoiced goods can be added if required. | Implemented | |
| A-AP-05 | Invoices that match within tolerance are system-approved and posted automatically (`auto_post_matched = true`), because the PO was approved in SupplyTrack. Any exception requires a human override with a note **and** a different person to approve. | Implemented, configurable | |
| A-AP-06 | Non-PO invoices are allowed only through a NON_PO_APPROVAL exception, which cannot be overridden until every line carries an expense code. | Implemented | |
| A-AP-07 | A corrected supplier invoice (higher source version) replaces the earlier version only if it is not yet posted; after posting, corrections must come as a supplier credit note. | Implemented | |
| A-AP-08 | Credit notes are applied automatically to the original invoice up to its open amount not already scheduled for payment; any excess stays as an unapplied supplier credit. | Implemented | |
| A-AP-09 | Retention is withheld from "payable now" until released (release workflow to be added). | Implemented (no release yet) | |
| A-AP-10 | Payment runs: preparer (AP officer) ≠ approver (Chief Accountant / Finance Controller); release to bank by Treasury or Finance Controller, also ≠ preparer. Postings happen only when the bank/M-PESA confirms a payment; a later bank return reverses the payment journal and reopens the invoice. | Implemented | |
| A-AP-11 | Approval limits apply with doc types `AP_INVOICE` and `PAYMENT_RUN` when configured (base currency). | Implemented | |

## Receivables, claims & collections (Increment 3)

| ID | Assumption | Default implemented | Sign-off |
|---|---|---|---|
| A-AR-01 | Each CliniTrack invoice line is split into a **payer share** and a **patient share** (co-pay, excess or non-covered amount sent by CliniTrack as `patient_share`). The two always add up to the line amount, revenue is recognised once, and each share becomes its own receivable item. FinTrack does not compute scheme benefits; CliniTrack does. | Implemented | |
| A-AR-02 | A corrected invoice (higher source version) replaces the earlier version (reversal + repost) only while the earlier version has no claim, receipt, credit, write-off or transfer. After that, corrections must come as `clinitrack.invoice.credited`. | Implemented | |
| A-AR-03 | A credit note may not exceed what is still open on the item. Refunding cash that was already received is a separate refund flow (not built yet; proposed for Increment 7 with cash & bank). | Implemented (refunds pending) | |
| A-AR-04 | Claims mirror the CliniTrack / payer-portal workflow (submitted, acknowledged, queried, resubmitted, approved, partially approved, rejected, closed). Claim events never post to the ledger: approval is not settlement. A payer item can be on only one live claim, which blocks double claiming. | Implemented | |
| A-AR-05 | A payer-rejected amount can be moved to the patient (DR patient debtors / CR payer debtors), limited to the rejected amount that is still open, by a claims officer. **Some schemes, including SHA, may prohibit balance-billing members for rejected amounts.** Finance should confirm which payers allow it; a per-payer switch can be added. | Implemented for all payers | |
| A-AR-06 | Doubtful-debt provision uses an ageing matrix by debtor type (days past due). Defaults: payers 0% / 1% / 2% / 5% / 15% / 40% and patients 2% / 5% / 15% / 30% / 60% / 100% for current, 1–30, 31–60, 61–90, 91–180 and 180+ days. Rates are configurable per company (`ar_provision_rates`). A run is prepared by one person and approved by another, and posts only the movement (DR bad and doubtful debts / CR allowance, or the reverse). Disputed items are provided for like any other. | Implemented, configurable | |
| A-AR-07 | Write-offs are posted against the allowance (DR allowance / CR debtors), so the next provision run tops the allowance back up. The requester (debt or AR staff) cannot approve their own request. Approval limits apply with doc type `AR_WRITE_OFF` (e.g. Finance Controller up to a threshold, CEO above). Items in dispute cannot be written off. | Implemented | |
| A-AR-08 | Every receipt is posted to **Unapplied receipts and patient deposits** (2400) first, then allocated to items. Cash that cannot be matched stays visible there and never reaches a debtor account by guesswork. Remittance references are unique per company and party. | Implemented | |
| A-AR-09 | Remittance auto-matching rules: line-specific advice is applied first; advice that names an adjudicated claim pays each line up to the approved amount first, then oldest line first; nothing is allocated beyond an item's open amount or the remittance's unallocated cash; whatever is left is recorded on the advice line with a reason. | Implemented | |
| A-AR-10 | Patient payments from CliniTrack (`clinitrack.payment.received`) are applied to the named invoice's patient items first, then the patient's oldest items. Any excess is held as a patient deposit. Patient cash never settles a payer's share. | Implemented | |
| A-AR-11 | Reversing an allocation (wrong invoice, bank recall) needs `ar:approve`; the item reopens and the cash returns to unapplied. | Implemented | |
| A-AR-12 | Due dates: payer share = invoice date + the payer's credit terms (SHA 90, AAR 30, Jubilee 45, corporate 60, government 90 days in the demo data); patient share is due on the invoice date. Ageing, collections and provisions all use days past due. | Implemented, terms configurable | |
| A-AR-13 | A promise to pay is **kept** once cash allocated to that debtor since the promise reaches the promised amount, and **broken** if the date passes first. It is re-evaluated on read and hourly by the worker. | Implemented | |
| A-AR-14 | Patients are identified only by CliniTrack's pseudonymous `patient_ref`; member references arrive already redacted. No names, ID numbers or phone numbers are stored in FinTrack. Patient statements are printed by CliniTrack, which holds the contact details. | Implemented | |
| A-AR-15 | Payer master data (code, type, credit terms) is maintained in FinTrack by `ar:approve` users. An unknown `payer_code` on an invoice retries and then dead-letters until the payer is set up and the event is replayed. | Implemented | |
| A-AR-16 | Opening a dispute flags every open item of that party on the invoice (the disputed amount is recorded on the dispute). Flagged items are left out of the collections worklist's overdue total and cannot be written off until resolved. | Implemented | |

## Payroll liabilities (Increment 4)

| ID | Assumption | Default implemented | Sign-off |
|---|---|---|---|
| A-PAY-01 | **Partial net pay is not allowed by default**: a pay run pays each employee's full open net pay. A company can switch on `allowPartialNetPay` (payroll:approve). Failed or returned salary payments are never lost: the net pay stays open and is re-queued on a later run. | Implemented, policy switch | |
| A-PAY-02 | PeopleTrack sends **approved** batches (`peopletrack.payroll.approved`). FinTrack re-validates them before anything is posted: per-employee arithmetic (earnings − deductions = net), control totals (count, gross, deductions, employer, net) and a SHA-256 content hash of the employee lines (`payrollCanonical` in `@fintrack/shared`). Any mismatch dead-letters the batch. | Implemented | |
| A-PAY-03 | A batch is posted only when a finance approver (`payroll:approve`, Chief Accountant or Finance Controller) approves it in FinTrack, within approval limits for doc type `PAYROLL_BATCH`. The approver can instead reject it back to PeopleTrack with a reason. | Implemented | |
| A-PAY-04 | Posting per batch version: DR salaries, allowances and reimbursements expense (by component mapping and department), DR employer contribution expense, CR net salaries payable (2100), CR each statutory or third-party payable (by creditor), DR/CR staff advances (1300) for advances paid and recoveries. The journal date is the pay date. | Implemented | |
| A-PAY-05 | **Replay protection**: the inbox ignores a repeated source version; a different batch id carrying identical content for the **same period** is rejected; only one live REGULAR payroll per facility and period is allowed (SUPPLEMENTARY and ADJUSTMENT batches are separate). Identical content in a different period is a normal month and is accepted. Enforced in the service and by partial unique indexes. | Implemented | |
| A-PAY-06 | **Corrections**: a higher source version replaces the earlier one (reversal and repost) only while no salary has been paid or put on a pay run and nothing has been remitted. After that, corrections must arrive as ADJUSTMENT batches that name the batch they adjust; they may carry negative amounts. | Implemented | |
| A-PAY-07 | A negative adjustment to a creditor (for example PAYE over-deducted and refunded to the employee) is set off against that creditor's oldest open liabilities. If nothing is open, it stays as a credit with that creditor until the next liability. A negative net pay (amount the employee owes) is posted to staff advances. | Implemented | |
| A-PAY-08 | **Due dates**: statutory deductions (PAYE, NSSF, SHIF, housing levy) fall due on the **9th of the month after the payroll period**; third-party deductions (SACCO, HELB) on the 15th in the demo data. Both are configurable per creditor and per company. Finance should confirm the current KRA/NSSF/SHA calendars and any working-day rule for the housing levy. | Implemented, configurable | |
| A-PAY-09 | Payroll creditors (statutory bodies and third parties) and their liability accounts are master data maintained in FinTrack by `payroll:approve` users. An unknown `creditor_code` retries, then dead-letters until the creditor is set up and the event is replayed. | Implemented | |
| A-PAY-10 | **Pay runs**: prepared by payroll (`payroll:manage`), approved by a different person (`payroll:approve`, limit doc type `PAYROLL_PAY_RUN`), released by treasury (`payroll:pay-execute`), who cannot be the preparer. One run uses one channel (bank transfer or M-PESA). Postings happen only on confirmed results: one journal per bank/M-PESA result file (DR net salaries / CR bank); a returned payment posts the reverse and re-opens the net pay. Re-importing the same result file does nothing. | Implemented | |
| A-PAY-11 | **Statutory remittances** are prepared against open liabilities (oldest first, never more than owed or already scheduled), approved by a second person (limit doc type `PAYROLL_REMITTANCE`) and marked paid by treasury with the bank reference. A returned remittance is reversed and the liability re-opens. Penalties and interest for late statutory payment are not computed. | Implemented | |
| A-PAY-12 | **Data minimisation**: FinTrack stores only a pseudonymous employee reference, department, net pay and component totals per batch; no names, ID or KRA PIN numbers and no per-employee salary breakdown. Payment destinations (bank account / M-PESA number) are encrypted with AES-256-GCM (`PII_ENCRYPTION_KEY`, required in production) and shown masked. They are decrypted only when treasury releases a pay run, and each release is audit-logged without the values. | Implemented | |
| A-PAY-13 | A payroll period can be locked by a payroll approver once no batch awaits approval; locked periods refuse new batches (corrections then go to an open period as adjustments). Unlocking needs `period:manage` and a reason. The GL fiscal period lock still applies to every posting. | Implemented | |
| A-PAY-14 | Payroll is posted in the company's base currency only. | Implemented | |

## Doctors' professional fees (Increment 5)

| ID | Assumption | Default implemented | Sign-off |
|---|---|---|---|
| A-DOC-01 | **Default model is collection-based revenue share.** A doctor's entitlement on a fee line is their share of the cash actually matched to that line in the receivables sub-ledger (`ar_items.amount_settled`), never of what was billed. Earned (share × billed) is shown as a memo only. Five models are supported by contract: retention split with pre-collection advance, 100% of collected fee, collection-based revenue share, guaranteed session/procedure minimum, and hybrid advance plus collection settlement. | Implemented | |
| A-DOC-02 | **Principal accounting**: the full fee line stays hospital revenue; the doctor's share is an expense (DR 5100 Doctors' professional fees / CR 2200 Doctor fund) recognised as collections are matched. If some doctors bill as agents (fees collected on their behalf), their lines should be credited to the fund without passing through revenue; that needs a decision per contract. | Implemented (principal) | |
| A-DOC-03 | Fee lines are CliniTrack invoice lines with a `doctor_ref`. The ref must match a registered doctor's code. Lines with an unknown doctor or with no approved contract covering the service (invoice) date are held as exceptions and accrue nothing; once the doctor and contract exist the next sync applies the contract retroactively. | Implemented | |
| A-DOC-04 | Contracts are effective-dated and need maker-checker approval (`doctors:manage` drafts, `doctors:approve` approves, never the same person). Approved contracts of one doctor cannot overlap; a contract can be shortened but not extended (a new contract is drafted instead), and cannot be shortened before lines already under it. A fee schedule (share by service line) overrides the default share. | Implemented | |
| A-DOC-05 | **Entitlement sync** runs hourly in the worker, on demand, and before every advance payment and settlement run. It posts one journal per run with signed deltas, so a reversed allocation, credit note or recall reduces the accrual automatically. Credit notes reduce billed; write-offs end collection. | Implemented | |
| A-DOC-06 | **Pre-collection advances** are allowed only on RETENTION_ADVANCE and HYBRID_ADVANCE contracts and only when a checker has approved an advance limit for the doctor. The amount is capped by the limit less outstanding and already-approved advances, and by what the doctor's uncollected lines support (advance % × collectible share − what the doctor already has from the line). Request (`doctors:manage`) → approve (`doctors:approve`, different person, limit doc type `DOCTOR_ADVANCE`) → pay (`doctors:pay-execute`, not the requester). Eligibility is re-checked under a company lock at approval and at payment. | Implemented | |
| A-DOC-07 | An advance is allocated to the doctor's uncollected lines oldest first and is **recovered from the first collections on those lines** (DR 2200 / CR 1310). If a line closes without enough collection (written off, credited, reversed) the remaining advance is recovered from the doctor's fund: **the doctor bears collection risk on advances**. A negative fund balance is shown as an overpaid doctor and is netted against the next settlement. | Implemented | |
| A-DOC-08 | **Guaranteed minimum**: units per month are distinct service days (SESSION) or fee lines (PROCEDURE) under the contract; guarantee = units × rate. At settlement-run approval the shortfall against what the doctor accrued for that month is topped up once per doctor and month. The part covered by the month's uncollected doctor share is recoverable (DR 1310) from later collections on those lines; the rest is expensed. When every line of the month has closed, any unrecovered top-up is released to expense: **the hospital bears collection risk on guarantees**. | Implemented | |
| A-DOC-09 | **Withholding tax** on professional fees is deducted at payment (advances and settlements) at the doctor's rate, default 5% (resident rate); non-resident doctors need their rate set. WHT is credited to 2120 and remitted with other withholding tax. | Implemented, rate per doctor | |
| A-DOC-10 | **Settlement runs** pay the positive fund balance plus guarantee top-ups. One run can be in preparation per company (so a balance can never be in two runs). Approval (different person, limit doc type `DOCTOR_SETTLEMENT`) refreshes figures to current balances and posts the top-ups; treasury records each result: paid (DR 2200 gross / CR bank net / CR WHT), failed (balance stays in the fund for the next run) or returned (disbursement reversed). | Implemented | |
| A-DOC-11 | Doctor payee accounts are encrypted (AES-256-GCM) and shown masked; revealing one needs `doctors:pay-execute` and is audit-logged without the value. | Implemented | |
| A-DOC-12 | Doctors' fees are in the company's base currency. Penalties, VAT on professional fees and doctor invoices (self-billing) are out of scope for this increment. | Implemented | |

## Budgets & vote heads (Increment 6)

| ID | Assumption | Default implemented | Sign-off |
|---|---|---|---|
| A-BUD-01 | **Commitment relief**: a PO line commits qty × unit price, net of recoverable VAT. Goods are relieved when received (GRN), services when the supplier invoice posts. Goods received but not yet invoiced are shown as a separate figure (received-not-invoiced) until the invoice posts, so available budget never drops or double-counts them between GRN and invoice. A price variance above the PO goes to actual only; relief never exceeds what was committed. | Implemented | |
| A-BUD-02 | **Five figures are kept apart and never equated**: appropriation (approved budget plus approved revisions), allocation (memo earmark of verified receipts), pre-commitment and commitment (requisitions and POs), actual (posted GL) and bank cash (GL bank accounts). Available = current appropriation − pre-commitments − commitments − received-not-invoiced − actual. An allocation posts no journal and moves no money. | Implemented | |
| A-BUD-03 | **Actuals come from the GL only**, on the expense or capital (asset) accounts mapped to a vote head. A facility-specific mapping wins over the company-wide one. AP invoices, payroll (5000–5030), doctors' fees (5100), bad debts and manual journals therefore consume vote heads through the same map; reversals net off. GL expense on unmapped accounts is reported as "outside the budget", never dropped. Control accounts cannot be mapped. | Implemented | |
| A-BUD-04 | Commitments follow the PO line's expense key to its GL account and then to the vote head, so a commitment and the later actual always land on the same vote head. A commitment whose account has no vote head is held as UNASSIGNED and is picked up as soon as the account is mapped. | Implemented | |
| A-BUD-05 | **SupplyTrack is never blocked.** A commitment that takes a vote head over its current appropriation, has no vote head, has no approved budget for its date, or is in a foreign currency is flagged as an exception for a checker to acknowledge (`budget:approve`). SupplyTrack can call `POST /budgets/funds-check` before approving a requisition or PO. Hard stops in SupplyTrack are a SupplyTrack policy decision. | Implemented (flag, not block) | |
| A-BUD-06 | Requisitions (`supplytrack.requisition.approved`, new event) create pre-commitments. A PO that carries `requisition_ref` converts them (the requisition's open amount is released and the PO commits its own amount), in either arrival order. PO events may now carry `status` CLOSED or CANCELLED; that releases whatever is still open. A manual release with a reason is also possible (`budget:manage`). | Implemented | |
| A-BUD-07 | **Budgets are maker-checker**: one live (draft or approved) budget per company and fiscal year; approval by a different person within approval-limit doc type `BUDGET` (on the total). Revisions are SUPPLEMENTARY (adds only), VIREMENT (moves between vote heads and must net to zero) or REDUCTION (takes only), approved by a different person within doc type `BUDGET_REVISION` (on the gross amount moved). A revision cannot take a vote head below zero or below what is already pre-committed, committed, received or spent. | Implemented | |
| A-BUD-08 | **Allocation sources are verified receipts only**: cash matched to invoice lines in the receivables sub-ledger (`ar_allocations`), in base currency. A part-paid invoice contributes only what was matched, never its billed amount. A receipt is allocated once (unique source per receipt). | Implemented | |
| A-BUD-09 | **Allocation order**: (1) restricted rules (payer and/or service line) by priority, a restricted percentage taking its share of the matching receipts; (2) unrestricted FIXED rules (amount per run) and PRIORITY rules (fill the vote head's unfunded appropriation, optionally capped per run) by priority; (3) unrestricted PERCENTAGE rules split what is left (they may not exceed 100% for any facility); (4) the remainder stays UNALLOCATED and may be assigned with MANUAL lines before approval. Runs are prepared (`budget:manage`) and approved by a different person (`budget:approve`); one run in preparation per company. | Implemented | |
| A-BUD-10 | A receipt reversed after its run was approved is **clawed back in the next run** in the proportions its slice (facility, payer, service line) was allocated by rules; a run whose receipts were reversed after preparation cannot be approved and must be prepared again. | Implemented | |
| A-BUD-11 | Report windows: appropriations, commitments (by commitment date) and actuals (by journal date) use the budget's start and end dates; open commitment balances are as at today. Foreign-currency commitments are listed but not included in base-currency budget figures until an FX policy exists (Increment 7). Monthly phasing of appropriations is not modelled yet. | Implemented | |

## Later increments: policy decisions needed before build

| ID | Question | Proposed default |
|---|---|---|
| A-KPI-01 *(Inc 8)* | KPI targets & weights | Proposed defaults only; require approval per role, facility, period; payer-caused delays excluded |
| A-DP-01 | Data retention | Financial records 7 years (Kenya tax law); patient identifiers minimised to opaque references; DPIA under Kenya Data Protection Act 2019 before go-live |
