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

## Later increments: policy decisions needed before build

| ID | Question | Proposed default |
|---|---|---|
| A-PAY-01 *(Inc 4)* | Payroll partial payment | Not allowed by default; per-employee rejected payments re-queued |
| A-DOC-01 *(Inc 5)* | Doctor fee default model | Collection-based revenue share for percentage contracts; advances only within approved limits |
| A-BUD-01 *(Inc 6)* | Commitment relief | Relieve on GRN for goods, on invoice for services |
| A-KPI-01 *(Inc 8)* | KPI targets & weights | Proposed defaults only; require approval per role, facility, period; payer-caused delays excluded |
| A-DP-01 | Data retention | Financial records 7 years (Kenya tax law); patient identifiers minimised to opaque references; DPIA under Kenya Data Protection Act 2019 before go-live |
