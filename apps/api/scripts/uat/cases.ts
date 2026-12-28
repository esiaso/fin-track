/**
 * The UAT test cases, written once and published two ways by `pnpm --filter @fintrack/api uat:docs`:
 * docs/uat/test-scripts.md (to read) and docs/uat/FinTrack-UAT-workbook.xlsx (for testers to record results).
 * Every case runs against the UAT company built by build-uat-company.ts. Screen and button names are as shown in
 * the app; document numbers are those the build creates.
 */

export interface Tester { key: string; name: string; role: string; does: string }
export interface UatCase {
  id: string;
  area: string;
  tester: string; // Tester.key
  title: string;
  /** What the case proves, in the finance team's words. */
  why: string;
  steps: string[];
  expected: string[];
  /** A second person needed for the case (maker-checker). */
  with?: string;
  /** The case checks a control: something that must be refused. */
  control?: boolean;
}

export const TESTERS: Tester[] = [
  { key: 'maker', name: 'Amina Accountant', role: 'Accountant', does: 'Drafts journals, budgets, vote heads, allocations and bank entries' },
  { key: 'checker', name: 'Brian Chief Accountant', role: 'Chief Accountant', does: 'Approves and posts: journals, invoices, payment runs, payroll, budgets, provisions' },
  { key: 'controller', name: 'Carol Finance Controller', role: 'Finance Controller', does: 'Second approvals, period close, KPI targets and publishing, settings' },
  { key: 'auditor', name: 'Dan Internal Auditor', role: 'Internal Auditor', does: 'Reads everything; checks the audit trail' },
  { key: 'apOfficer', name: 'Faith AP Officer', role: 'AP Officer', does: 'Supplier invoices, match exceptions, payment runs' },
  { key: 'treasury', name: 'George Treasury Officer', role: 'Treasury Officer', does: 'Releases payments, records bank results, matches the bank' },
  { key: 'arOfficer', name: 'Hassan AR Officer', role: 'AR Officer', does: 'Remittances and receipts' },
  { key: 'claimsOfficer', name: 'Irene Claims Officer', role: 'Claims Officer', does: 'Claims follow-up' },
  { key: 'debtManager', name: 'James Debt Manager', role: 'Debt Manager', does: 'Collections, write-offs, provisions, officer targets and reviews' },
  { key: 'payrollAccountant', name: 'Kevin Payroll Accountant', role: 'Payroll Accountant', does: 'Pay runs and statutory remittances' },
  { key: 'feesAccountant', name: 'Lucy Doctor Fees Accountant', role: 'Accountant (doctors’ fees)', does: 'Doctors, contracts, advances, settlement runs' },
  { key: 'claimsManager', name: 'Mary Claims Manager', role: 'Claims Manager', does: 'Claims team targets and reviews' },
  { key: 'debtOfficer', name: 'Nelson Debt Officer', role: 'Debt Officer', does: 'SHA and AAR portfolio' },
  { key: 'debtOfficer2', name: 'Olive Debt Officer', role: 'Debt Officer', does: 'Corporate, government and patient portfolio' },
  { key: 'dpo', name: 'Pauline Data Protection Officer', role: 'Data Protection Officer (company)', does: 'Access log, holds, data requests' },
  { key: 'admin', name: 'Sam System Administrator', role: 'System Administrator', does: 'Adds people and asks for role changes; disables leavers' },
  { key: 'groupDpo', name: 'Ruth Group Data Protection Officer', role: 'Data Protection Officer (group)', does: 'Retention runs and group legal holds' },
  { key: 'creditManager', name: 'Rose Credit Control Manager', role: 'Credit Control Manager', does: 'Approves credit limits and payment plans, owns letter wording; owns debtor days; reads the credit control KPIs' },
  { key: 'kpiOwner', name: 'Tom Billing Lead', role: 'KPI owner (job role held in CliniTrack)', does: 'Owns the billing error KPI' },
  { key: 'tariffManager', name: 'Tina Tariff & Costing Manager', role: 'Tariff & Costing Manager', does: 'Chargemaster import, item costs, staff cost rates, price change requests, review schedules' },
  { key: 'tariffOfficer', name: 'Victor Tariff Compliance Officer', role: 'Tariff Compliance Officer', does: 'Billed price exceptions' },
  { key: 'committee1', name: 'Dr Grace Tariff Committee', role: 'Tariff Committee member', does: 'Approves or rejects price changes and staff cost rates' },
  { key: 'committee2', name: 'Peter Tariff Committee', role: 'Tariff Committee member', does: 'The second committee approval' },
];

export const CASES: UatCase[] = [
  // ── General ledger ──
  {
    id: 'GL-01', area: 'General ledger', tester: 'maker', with: 'checker', title: 'Post a manual journal with maker-checker',
    why: 'Manual journals need a second person, and only balanced journals reach the ledger.',
    steps: ['Open General ledger → New journal.', 'Enter date 15 Nov 2026 and a description. Add two lines on non-control accounts (e.g. 6100 Utilities debit 10,000; 2300 Accrued Expenses credit 10,000).', 'Change the credit to 9,000 and try to save.', 'Put the credit back to 10,000 and choose Save draft, then Validate.', 'Try Approve as yourself.', 'Sign in as the Chief Accountant, open the journal from Journals, Approve, then Post to ledger.'],
    expected: ['At step 3 the form shows "Difference 1000.00" and will not save.', 'At step 5 the approval is refused: the maker cannot approve their own journal.', 'After step 6 the journal is POSTED with a journal number, and appears in the Trial balance.'],
  },
  {
    id: 'GL-02', area: 'General ledger', tester: 'maker', control: true, title: 'Manual journals cannot touch control accounts',
    why: 'Bank, debtors, creditors and payroll control accounts are only changed by their sub-ledgers.',
    steps: ['Open New journal.', 'Look for 1000 Bank, 1100 Debtors - SHA or 2000 Trade Creditors in the account list.'],
    expected: ['Control accounts are not offered for manual journals. (Through the API the posting is refused with CONTROL_ACCOUNT.)'],
  },
  {
    id: 'GL-03', area: 'General ledger', tester: 'checker', title: 'Approve the pending prepayment reclass',
    why: 'Work waiting for a checker is visible and can be completed.',
    steps: ['Open Journals and find "Reclass prepaid insurance" (status VALIDATED).', 'Approve, then Post to ledger.'],
    expected: ['The journal is POSTED. Prepayments (1500) falls by 41,666.67 in the Trial balance.'],
  },
  {
    id: 'GL-04', area: 'General ledger', tester: 'checker', title: 'Correct a posted journal by reversal only',
    why: 'Posted history is never edited.',
    steps: ['Open a POSTED journal (e.g. "Accrue October water bill").', 'Look for a way to edit amounts.', 'Enter a reason and choose Reverse journal.'],
    expected: ['Posted lines cannot be edited.', 'A reversing journal is posted and linked; the original shows REVERSED. Both stay in the audit trail.'],
  },
  {
    id: 'GL-05', area: 'General ledger', tester: 'controller', title: 'Trial balance balances for the company',
    why: 'Debits equal credits after everything the build posted.',
    steps: ['Open Trial balance for 30 Nov 2026.'],
    expected: ['Total debits equal total credits. Control accounts (debtors, creditors, payroll, doctors) show balances.'],
  },
  {
    id: 'GL-06', area: 'General ledger', tester: 'controller', title: 'Soft-close a period and block back-dated postings',
    why: 'Closed periods protect reported numbers.',
    steps: ['Open Periods and soft-close 2026-09.', 'As the Accountant, try to save and validate a journal dated 15 Sep 2026; as the Chief Accountant try to post it.', 'Re-open 2026-09 if your process allows, or leave it closed.'],
    expected: ['Posting into 2026-09 is refused while it is closed.'],
    control: true,
  },
  // ── Accounts payable ──
  {
    id: 'AP-01', area: 'Accounts payable', tester: 'apOfficer', title: 'Review the 3-way match price exception',
    why: 'Invoices outside tolerance never post on their own.',
    steps: ['Open Accounts payable → Match exceptions.', 'Open invoice AFD-1177 from Afya Diagnostics.'],
    expected: ['AFD-1177 is held because its price (2,650) is 6% above the PO price (2,500). It has not posted to the ledger.', 'The Chief Accountant can Override (with a reason) or the invoice can be put on Hold or Disputed.'],
  },
  {
    id: 'AP-02', area: 'Accounts payable', tester: 'apOfficer', control: true, title: 'A resent duplicate invoice is not recorded twice',
    why: 'Duplicate supplier invoices must never be paid twice.',
    steps: ['Open Integration and filter on dead-lettered events.', 'Find the SupplyTrack invoice " kms 8902 " (the same invoice as KMS-8902 with different formatting).', 'Open Supplier invoices and search 8902.'],
    expected: ['The resent invoice is dead-lettered as DUPLICATE_INVOICE, naming KMS-8902.', 'Only one KMS-8902 exists in Supplier invoices.'],
  },
  {
    id: 'AP-03', area: 'Accounts payable', tester: 'apOfficer', with: 'checker', title: 'Pay a supplier through a payment run',
    why: 'Payments need preparer, approver and releaser, and settle invoices partially or fully.',
    steps: ['Open Payment runs → New, pick KMS-8902 (34,800 due) and Create run.', 'As the Chief Accountant, open the run and Approve.', 'As the Treasury Officer, Release to bank, then record one item as paid with a bank reference.'],
    expected: ['The AP Officer cannot approve their own run.', 'Paid items reduce the supplier balance; withholding tax is posted separately to 2120.', 'A part-paid invoice stays open for the remainder.'],
  },
  {
    id: 'AP-04', area: 'Accounts payable', tester: 'treasury', title: 'Record a rejected bank payment',
    why: 'A failed payment must not reduce what we owe.',
    steps: ['Open the payment run PR-000001 (one item still awaiting the bank).', 'Record the remaining item as rejected, with a reason.'],
    expected: ['Nothing is posted for the rejected item; the invoice is payable again.'],
  },
  {
    id: 'AP-05', area: 'Accounts payable', tester: 'auditor', title: 'Supplier ageing ties to the ledger',
    why: 'The sub-ledger agrees with the AP control account.',
    steps: ['Open Supplier ageing as at 30 Nov 2026.', 'Compare the total with account 2000 Trade Creditors in the Trial balance.'],
    expected: ['The ageing total equals the 2000 balance (the reconciliation check shows no difference).'],
  },
  {
    id: 'AP-06', area: 'Accounts payable', tester: 'apOfficer', title: 'Apply a contractor’s mobilisation advance to their first certificate',
    why: 'An advance already paid must reduce what we pay on the invoice, never be paid twice.',
    steps: ['Open Accounts payable → Prepayments and open ADV-000001 (Jenga Builders, 580,000, Paid).', 'Under Apply to an invoice, choose JBL-IPC-01 and try 580,000.01, then 580,000.', 'Open JBL-IPC-01, then Payment runs → New with invoices due by 31 Dec 2026.'],
    expected: ['580,000.01 is refused: only 580,000 is paid and unapplied.', 'After applying 580,000, ADV-000001 shows 0 available and JBL-IPC-01 shows 580,000 settled as “prepayment applied”; its posting is DR 2000 Trade Creditors / CR 1510 Supplier Advances.', 'The new payment run offers JBL-IPC-01 with 480,000 payable (1,160,000 less 580,000 applied, less 100,000 retention).'],
  },
  {
    id: 'AP-07', area: 'Accounts payable', tester: 'apOfficer', with: 'checker', control: true, title: 'Release retention only with a second person’s approval',
    why: 'Retention protects the hospital until the works are accepted; releasing it is a decision for someone other than the requester.',
    steps: ['Open Accounts payable → Retention. JBL-IPC-01 holds 100,000.', 'Ask for a release of 50,000 with the reason “Practical completion of phase 1”, then try to Approve it yourself.', 'As the Chief Accountant, Approve it.'],
    expected: ['Asking for more than 100,000 is refused.', 'The AP Officer cannot approve their own request.', 'After approval 50,000 is still held, and the amount payable on JBL-IPC-01 in a new payment run rises by 50,000.'],
  },
  {
    id: 'AP-08', area: 'Accounts payable', tester: 'apOfficer', with: 'checker', control: true, title: 'Returned goods stop the invoice being paid in full',
    why: 'We must not pay for goods we sent back before the supplier credits us.',
    steps: ['Open Accounts payable → Purchase returns. RTN-0412 (12 boxes of gloves, PO-1003) is Awaiting credit note.', 'Open KMS-9015 and try to put it in a new payment run.', 'As the Chief Accountant, close RTN-0412 without a credit note with the reason “Supplier replaced the boxes”.'],
    expected: ['RTN-0412 expects an 11,832 credit (12 × 850 plus VAT) and holds KMS-9015.', 'KMS-9015 is On hold and is not offered for payment.', 'Once the return is closed, KMS-9015 is released and offered for payment again. When a supplier credit note arrives instead, the return becomes Credited and the hold lifts by itself.'],
  },
  {
    id: 'AP-09', area: 'Accounts payable', tester: 'apOfficer', with: 'checker', control: true, title: 'Raise a supplier deposit with maker-checker',
    why: 'A deposit is money out before goods arrive, so it needs the same approval as an invoice.',
    steps: ['Open Prepayments → Raise a prepayment: Jenga Builders, Nairobi, PO-3101, 100,000 + 16,000 VAT, purpose “Advance for theatre doors”. Submit.', 'Try to Approve it yourself.', 'As the Chief Accountant, Approve it, then open Payment runs → New.'],
    expected: ['The AP Officer cannot approve their own prepayment.', 'After approval it posts DR 1510 Supplier Advances / CR 2000 Trade Creditors, 116,000.', 'It is offered in the new payment run with 3,000 withholding tax to deduct at payment.'],
  },
  // ── Receivables & claims ──
  {
    id: 'AR-01', area: 'Receivables & claims', tester: 'arOfficer', title: 'Payer and patient shares are tracked separately, revenue once',
    why: 'Co-pays must not double-count revenue.',
    steps: ['Open Debtor invoices and open NBO-INV-24110 (AAR, patient PT-7Q2K91).'],
    expected: ['Each line shows an AAR item and a patient item (10% co-pay). Revenue is the line total, posted once.'],
  },
  {
    id: 'AR-02', area: 'Receivables & claims', tester: 'arOfficer', title: 'Match a remittance to invoice lines and keep the rest unapplied',
    why: 'Remittance advice is matched line by line; unknown items never disappear.',
    steps: ['Open Remittances and open SHA-EFT-261120-01.', 'Look at how 14,000 was applied.'],
    expected: ['13,550 is applied to claim SHA-CLM-0901 on NBO-INV-24001 (the 1,000 tariff rejection is not paid).', '450 for NBO-INV-23950 (unknown to FinTrack) stays unapplied, visible and refundable.'],
  },
  {
    id: 'AR-03', area: 'Receivables & claims', tester: 'arOfficer', title: 'Apply an unmatched corporate payment',
    why: 'Cash received without advice can be applied later.',
    steps: ['Open remittance KPC-EFT-118230 (10,000, not matched).', 'Allocate it to NBO-INV-24150 lines.', 'Try to allocate more than 10,000 in total.'],
    expected: ['Allocations reduce the KPC debtor balance.', 'Allocating more than the remittance or more than an item’s balance is refused.'],
    control: true,
  },
  {
    id: 'AR-04', area: 'Receivables & claims', tester: 'claimsOfficer', title: 'Claim status is separate from settlement',
    why: 'A payer’s decision and the cash are different facts.',
    steps: ['Open Claims.', 'Compare SHA-CLM-0901 (adjudicated, paid), SHA-CLM-0944 (queried) and SHA-CLM-1012 (submitted). (Run this before AR-08 and AR-09, which record SHA’s decisions on 0944 and 1012.)'],
    expected: ['Each claim shows its payer status (approved / queried / submitted) and, separately, how much has been settled.'],
  },
  {
    id: 'AR-05', area: 'Receivables & claims', tester: 'debtManager', with: 'checker', title: 'Write off a patient balance with approval',
    why: 'Write-offs need a reason and a second person.',
    steps: ['Open Write-offs & provisions and find the 4,200 write-off for NBO-INV-24072.', 'As the Chief Accountant, choose Approve & post.'],
    expected: ['The Debt Manager could not approve their own request.', 'After approval the patient balance is zero and 6500 Bad and Doubtful Debts is charged.'],
  },
  {
    id: 'AR-06', area: 'Receivables & claims', tester: 'debtOfficer2', title: 'Record collections follow-up',
    why: 'Promises and contacts drive the collections worklist and KPIs.',
    steps: ['Open Collections.', 'For Ministry of Health, Save contact (call) and Record promise for 15,000 on 20 Dec 2026.'],
    expected: ['The contact and promise appear on the worklist with the next action date.'],
  },
  {
    id: 'AR-07', area: 'Receivables & claims', tester: 'auditor', title: 'Debtor ageing and statements',
    why: 'Ageing by payer agrees with the debtors control accounts.',
    steps: ['Open Receivables overview.', 'Compare debtor totals with 1100-1130 in the Trial balance.'],
    expected: ['The AR reconciliation shows no difference.'],
  },
  {
    id: 'AR-08', area: 'Receivables & claims', tester: 'arOfficer', with: 'debtManager', control: true, title: 'Upload an SHA remittance advice and apply it with a second person',
    why: 'Payer advices are loaded from the payer’s own file, checked before anything posts, and applied by someone else. Disallowed amounts become claim decisions and stay open on the invoice; money for unknown invoices stays unapplied.',
    steps: [
      'Open Receivables & claims → Payer file uploads. Under Remittance advice choose Excel template and CSV template and open them: the columns and the Notes sheet explain what goes where.',
      'Choose payer Social Health Authority and the file sha-remittance-2026-11-28.csv (in the UAT pack, files folder), then Upload and check.',
      'Read the upload: the columns read, the ignored columns, and each row’s check and notes.',
      'Check that you are offered Cancel upload but not Apply. Then upload the same file again.',
      'Sign in as the Debt Manager, open the upload from Payer file uploads and choose Apply.',
      'Open the remittance SHA-EFT-261128-07 and claim SHA-CLM-1012.',
    ],
    expected: [
      'At step 2 nothing is posted: the upload is a draft. Headings are found on row 3 below SHA’s banner; Patient Name and SHA Member No are listed as ignored and are not kept anywhere.',
      'Row 4 (SHA-CLM-1012, NBO-INV-24102) is OK: it records the claim as partially approved and will apply 10,000.00. Row 5 (NBO-INV-23988, not in FinTrack) is a warning: 1,200.00 will stay unapplied. The TOTAL line is not read as a row.',
      'At step 4 the second upload is refused: the file was already uploaded.',
      'After step 5 the upload is applied: 10,000.00 applied, 1,200.00 unapplied, 1 claim decision. Remittance SHA-EFT-261128-07 is 11,200.00 received on 28 Nov 2026, partially allocated.',
      'SHA-CLM-1012 is partially approved: 10,000 approved and 600 rejected (Pharmacy above SHA tariff), spread over the lines with consultation approved first. 600 stays open on NBO-INV-24102 for follow-up or transfer to the patient.',
    ],
  },
  {
    id: 'AR-09', area: 'Receivables & claims', tester: 'claimsOfficer', with: 'claimsManager', title: 'Upload an SHA claim status report',
    why: 'Payer decisions arrive in bulk; each claim only moves the way the claim workflow allows, and nothing posts to the ledger.',
    steps: [
      'Open Payer file uploads, choose Claim status, payer Social Health Authority and the file sha-claim-status-2026-11-30.xlsx (in the UAT pack, files folder). Upload and check.',
      'Read the three rows.',
      'Sign in as the Claims Manager, open the upload and choose Apply. Open Claims.',
    ],
    expected: [
      'SHA-CLM-0944 (queried) will be recorded as approved: approved 14,900.00, rejected 0.00.',
      'SHA-CLM-0901 is a warning: it is already partially approved and cannot become approved, so it is skipped. SHA-CLM-0999 is a warning: not found, skipped.',
      'After applying: 1 claim decision, 0 status changes, 2 rows skipped. SHA-CLM-0944 is approved and still unsettled; no journal was posted.',
    ],
  },
  {
    id: 'AR-10', area: 'Receivables & claims', tester: 'arOfficer', with: 'debtManager', control: true, title: 'A payer file with mistakes cannot be applied',
    why: 'A wrong file is stopped whole rather than half-posted.',
    steps: [
      'Open the CSV template for a remittance advice in Excel. Keep the two example rows, change the second row’s Amount paid to abc and the first row’s Payment date to 31/02/2026. Save as CSV.',
      'Upload it for AAR Insurance.',
      'Sign in as the Debt Manager and open the upload. Choose Reject with a reason.',
    ],
    expected: [
      'Both rows are in error with the reason on each row (not a date; not an amount).',
      'The Debt Manager cannot Apply it (the button is off; through the API it is refused with FILE_HAS_ERRORS). After Reject it is rejected with the reason and the same file can be uploaded again once fixed.',
    ],
  },
  // ── Payroll ──
  {
    id: 'PR-01', area: 'Payroll liabilities', tester: 'checker', title: 'Approve the Kisumu payroll batch',
    why: 'Payroll posts only after finance approves the PeopleTrack batch against its control totals.',
    steps: ['Open Payroll batches and open PT-KSM-2026-11 (pending).', 'Check the control totals, then Approve and post.'],
    expected: ['Expense, net salaries and each statutory liability (PAYE, NSSF, SHIF, AHL, SACCO) are posted once.'],
  },
  {
    id: 'PR-02', area: 'Payroll liabilities', tester: 'auditor', control: true, title: 'A corrected batch replaces the original; replays are refused',
    why: 'Payroll must never be posted twice.',
    steps: ['Open PT-NBO-2026-11.', 'Look at its versions.', 'Open Integration and look for any second copy.'],
    expected: ['Version 2 (late overtime) is the posted one; version 1 was superseded before approval.', 'There is only one regular November batch for Nairobi.'],
  },
  {
    id: 'PR-03', area: 'Payroll liabilities', tester: 'treasury', title: 'Release the approved M-PESA pay run',
    why: 'Net pay is released by treasury and every reveal of account numbers is logged.',
    steps: ['Open Salary pay runs and open the November M-PESA run (approved).', 'Release to M-PESA, Get payment file, then record the results (all paid).'],
    expected: ['Payee numbers appear only in the payment file; the access log records the decryption.', 'Net salaries payable for those staff falls to zero.'],
  },
  {
    id: 'PR-04', area: 'Payroll liabilities', tester: 'payrollAccountant', title: 'Re-pay the failed bank payment',
    why: 'Failed salary payments are re-queued, not lost.',
    steps: ['Open the November bank run: one item FAILED (account dormant).', 'Create a new bank run; the failed amount is offered again.'],
    expected: ['The failed net pay is still owed and can be paid in a new run; nothing is paid twice.'],
  },
  {
    id: 'PR-05', area: 'Payroll liabilities', tester: 'checker', with: 'treasury', title: 'Approve and pay the November PAYE remittance',
    why: 'Statutory liabilities are settled through approved remittances, never overpaid.',
    steps: ['Open Statutory remittances: KRA-PRN-2026120800117 is awaiting approval.', 'Approve it; as Treasury, record it as paid.'],
    expected: ['PAYE payable (2110) falls by the remitted amount and the November PAYE no longer shows as due in the ageing.'],
  },
  {
    id: 'PR-06', area: 'Payroll liabilities', tester: 'maker', control: true, title: 'A locked payroll period cannot be changed',
    why: 'October is closed for payroll.',
    steps: ['Try to approve or post anything for payroll period 2026-10 (e.g. an adjustment).'],
    expected: ['It is refused: 2026-10 is locked.'],
  },
  // ── Doctors' fees ──
  {
    id: 'DR-01', area: "Doctors' fees", tester: 'feesAccountant', title: 'Fees follow collections, under each contract model',
    why: 'Doctors are paid from money actually collected for their lines.',
    steps: ["Open Doctors' fees overview.", 'Open Dr Brian Mwangi (100% of collected) and Dr Fatuma Hassan (60% share, 40% on lab).'],
    expected: ['Entitlements equal the collected amounts × the contract rates; uncollected lines earn nothing yet.'],
  },
  {
    id: 'DR-02', area: "Doctors' fees", tester: 'feesAccountant', with: 'checker', control: true, title: 'Advances stay within the approved limit and line capacity',
    why: 'Pre-collection advances are capped.',
    steps: ['Open Advances & exposure. Dr Grace Wanjiru has a 10,000 advance awaiting approval.', 'Request another advance of 50,000 for her.', 'As the Chief Accountant, approve the 10,000 advance.'],
    expected: ['The 50,000 request is refused (OVER_ALLOCATION) with what she is eligible for.', 'The 10,000 advance is approved and shows as exposure until collections recover it.'],
  },
  {
    id: 'DR-03', area: "Doctors' fees", tester: 'feesAccountant', with: 'checker', title: 'Prepare and approve the November settlement run',
    why: 'Settlements pay what is due net of advances and withholding tax.',
    steps: ['Open Settlement runs and Prepare settlement run for 2026-11.', 'As the Chief Accountant, Approve; as Treasury, record results.'],
    expected: ['Each doctor’s amount is entitlement less recovered advances less withholding tax; a guaranteed-minimum top-up is added where the share falls short.', 'Dr Hassan’s failed October payment is still owed.'],
  },
  {
    id: 'DR-04', area: "Doctors' fees", tester: 'auditor', title: 'Doctors’ fund reconciles to the ledger',
    why: 'The doctors’ fund sub-ledger agrees with 2200 and 1310.',
    steps: ["Open Doctors' fees overview → reconciliation."],
    expected: ['No difference between the fund statements and accounts 2200 / 1310.'],
  },
  // ── Budgets ──
  {
    id: 'BG-01', area: 'Budgets & vote heads', tester: 'controller', title: 'Budget vs commitment vs actual',
    why: 'Commitments show before money is spent.',
    steps: ['Open Budget vs actual for FY2026.', 'Drill into VH-DRUGS and VH-UTIL.'],
    expected: ['VH-DRUGS shows the IV sets PO as committed and the gloves invoice as actual.', 'VH-UTIL is over budget (available below zero) once the power-factor PO is committed, and the over-budget exception is listed; SupplyTrack was not blocked.'],
  },
  {
    id: 'BG-02', area: 'Budgets & vote heads', tester: 'checker', title: 'Approve the supplementary budget',
    why: 'Budget changes need approval.',
    steps: ['Open Appropriations; the 650,000 ultrasound supplementary is pending.', 'Approve it.'],
    expected: ['VH-CAPEX current budget rises by 650,000; the original and the revision are both visible.'],
  },
  {
    id: 'BG-03', area: 'Budgets & vote heads', tester: 'maker', with: 'checker', title: 'Allocate verified receipts to vote heads',
    why: 'Allocations are memo only: not a bank transfer, not an expense.',
    steps: ['Open Receipt allocations; one run (from the 27 Nov SHA receipt) is awaiting approval.', 'Review the lines by rule, then approve as the Chief Accountant.', 'Check the bank balance and the Trial balance.'],
    expected: ['Amounts follow the rule order (SHA lab 40% to the reagents fund, consultations 35% to doctors’ fees, …).', 'No journal is posted and no bank balance moves.'],
  },
  {
    id: 'BG-04', area: 'Budgets & vote heads', tester: 'controller', title: 'Foreign-currency orders count against the budget in shillings',
    why: 'A US-dollar purchase order uses up budget like a shilling one, at the approved rate for its date.',
    steps: ['Open Commitments and find PO-3002/1 (CT scanner X-ray tube, USD 6,500).', 'Note the shilling amount and rate under the open amount.', 'Open Budget vs actual and look at Medical equipment (capital).'],
    expected: ['The commitment shows KES 846,560.00 at the approved 25 November rate (130.24), not a "No exchange rate" exception.', 'Medical equipment (capital) includes that amount in Committed and is now over budget, so the PO line is flagged Over budget for the Chief Accountant, as a shilling order would be.', 'A later rate does not change it: the commitment keeps the rate it was booked at.'],
  },
  // ── Cash ──
  {
    id: 'CB-01', area: 'Cash & bank', tester: 'treasury', title: 'Match the doctors’ bulk payment',
    why: 'One bank line can settle several ledger lines.',
    steps: ['Open Reconcile for EQ-OPS.', 'Select the bank line "BULK PAYMENT DOCTOR FEES" and the matching ledger lines (EQB-BULK-5521-…).', 'Match them.'],
    expected: ['After matching, the bank line and its ledger lines leave the unmatched lists, and the unrecorded-debits figure drops by 82,650.'],
  },
  {
    id: 'CB-02', area: 'Cash & bank', tester: 'checker', title: 'Approve the suspense entry for the unidentified deposit',
    why: 'Bank-only items post through approved bank entries.',
    steps: ['Open Bank entries & transfers; the 4,800 branch deposit to suspense awaits approval.', 'Approve it.'],
    expected: ['1999 Suspense is credited 4,800; the bank line is matched.'],
  },
  {
    id: 'CB-03', area: 'Cash & bank', tester: 'checker', with: 'maker', title: 'Approve the November bank reconciliation',
    why: 'A reconciliation is approved only at zero difference.',
    steps: ['Open Reconciliations; the November month-end reconciliation is submitted.', 'Review deposits in transit and unpresented payments; approve.'],
    expected: ['Adjusted bank equals adjusted book (difference 0.00). Approved matches are frozen.'],
  },
  {
    id: 'CB-04', area: 'Cash & bank', tester: 'arOfficer', with: 'checker', control: true, title: 'Refund unapplied cash, never more than is unapplied',
    why: 'Refunds come only from unapplied receipts.',
    steps: ['Open Refunds and raise a refund of 450 on SHA-EFT-261120-01 (450 unapplied).', 'Try a refund of 5,000 on the same remittance.', 'As the Chief Accountant, approve the 450 refund.'],
    expected: ['The 5,000 refund is refused: more than is unapplied.', 'The 450 refund is approved; the remittance has nothing left unapplied.'],
  },
  {
    id: 'CB-05', area: 'Cash & bank', tester: 'controller', title: 'Cash position and 13-week forecast',
    why: 'Treasury sees today’s cash and the coming weeks.',
    steps: ['Open Cash position, then Cash forecast.'],
    expected: ['Balances by account; the forecast includes the capitation grant (15 Dec) and loan instalment (5 Jan) and expected payer receipts.'],
  },
  // ── KPIs and reports ──
  {
    id: 'KP-01', area: 'Performance', tester: 'debtOfficer', with: 'debtManager', title: 'See my scorecard and appeal a KPI',
    why: 'Officers can see how they are measured and challenge it.',
    steps: ['Open KPI scorecards and open your November scorecard (published).', 'Open Appeals; your appeal on "collected" is pending.'],
    expected: ['The scorecard shows each KPI with target, actual, weight and score; payer-delayed items are excluded.', 'The appeal waits for the Debt Manager’s decision, with before/after history.'],
  },
  {
    id: 'KP-02', area: 'Performance', tester: 'controller', with: 'claimsManager', control: true, title: 'Targets score only after a second person approves them',
    why: 'Nobody sets and approves their own team’s targets.',
    steps: ['Open Targets & weights; the Claims Officer targets for Q1 2027 are a draft by the Claims Manager.', 'As the Claims Manager, try to approve them.', 'As the Finance Controller, approve them.'],
    expected: ['The Claims Manager cannot approve; the Finance Controller can.'],
  },
  {
    id: 'RP-01', area: 'Reports', tester: 'controller', title: 'Build a management pack in PDF and Excel',
    why: 'Month-end packs come straight from the ledger.',
    steps: ['Open Reports, choose trial balance, AR ageing, budget vs actual and doctors’ fund; build as PDF and as Excel.', 'Download both.'],
    expected: ['Both files open; figures match the screens; each run records a SHA-256 fingerprint.'],
  },
  {
    id: 'RP-02', area: 'Reports', tester: 'controller', title: 'Scheduled packs',
    why: 'Packs arrive without anyone running them.',
    steps: ['Open Schedules; the weekly cash & collections pack ran once. Choose Run now on the month-end pack.'],
    expected: ['The run appears with its files; recipients can download it.'],
  },
  // ── Finance operations KPIs ──
  {
    id: 'FO-01', area: 'Finance operations KPIs', tester: 'controller', title: 'Read the register and the records behind a KPI',
    why: 'All 24 framework KPIs are in one place, each with its owner, its target and the records it was measured on.',
    steps: [
      'Open Performance → Finance operations KPIs.',
      'Open 2.3 Claims rejection rate. Under Period choose 2026-11, then 2026-10.',
      'Open 3.1 Days sales outstanding and choose period 2026-11.',
      'Back on the register, choose Export PDF.',
    ],
    expected: [
      'The register lists 24 KPIs under 8 areas. None shows Awaiting data: every KPI is computed from FinTrack records or the CliniTrack, PeopleTrack and SupplyTrack feeds.',
      'Targets show "not approved" with "1 awaiting approval". 3.1 is owned by Rose Credit Control Manager; the others show Not named.',
      '2.3 for 2026-11 is 5.28%: 3,500 rejected of 66,350 claimed, listing JUB-C-7781 (2,500) and SHA-CLM-0901 (1,000) as against the KPI. October is 0.00% (21,375 claimed, nothing rejected).',
      '3.1 for 2026-11 is 214.94 days: 566,375 open over 961,800 billed in the 365 days to 30 Nov, with NBO-INV-30108 (100,000) the largest open item.',
      'The PDF has a Finance operations KPIs section with all 24 KPIs.',
    ],
  },
  {
    id: 'FO-02', area: 'Finance operations KPIs', tester: 'checker', with: 'controller', control: true, title: 'Approve KPI targets (maker-checker) and freeze results',
    why: 'A target counts only when a second person agrees it, and a result once frozen never changes.',
    steps: [
      'As the Finance Controller, open Performance → KPI owners & targets. Look at the 24 targets awaiting approval (the framework defaults from 1 Oct 2026).',
      'Sign in as the Chief Accountant and open KPI owners & targets.',
      'On 3.1 Days sales outstanding, try Reject with no note, then type "Hold at 60 days until the SHA backlog clears" and Reject.',
      'Approve every other target.',
      'As the Finance Controller, propose 3.1 target 60, amber band 15, from 1 Oct 2026. As the Chief Accountant, approve it.',
      'As the Finance Controller, choose Freeze ended periods now, then open 2.3 Claims rejection rate for 2026-10 and for 2026-11.',
    ],
    expected: [
      'At step 1 the Controller has no Approve button on targets they proposed ("you: someone else decides").',
      'Reject stays unavailable until a note is typed. 3.1 moves to Decided targets as Rejected with the note.',
      'After step 5 the register shows 3.1 at 214.94 days in red against at most 60, 2.3 for 2026-11 red against at most 3%, 5.1 and 8.1 green.',
      'After step 6, periods that ended more than their grace days ago (10 days for monthly KPIs, 3 for weekly) show frozen with the date; later periods stay live. Proposing and approving a new target afterwards does not change a frozen result.',
    ],
  },
  {
    id: 'FO-03', area: 'Finance operations KPIs', tester: 'controller', with: 'kpiOwner', control: true, title: 'Name KPI owners, who see only their own KPIs',
    why: 'Each KPI has one accountable owner who holds the matching role, and people only see the KPIs that concern them.',
    steps: [
      'Open KPI owners & targets. Under Name an owner choose 3.2 Debt over 90 days and look at the Person list.',
      'Choose 1.2 Billing error rate, person Tom Billing Lead, whole company, from 1 Dec 2026, and Name owner.',
      'Sign in as Tom Billing Lead and open Performance → Finance operations KPIs. Open 1.2, then try the address /fop/CREDIT_DSO.',
      'Sign in as Rose Credit Control Manager and open the register.',
    ],
    expected: [
      'The 3.2 list is empty, with a note that nobody holds the Senior credit officer role yet.',
      'Tom appears under Owners for 1.2 from 1 Dec 2026.',
      'Tom sees only 1.2 Billing error rate. Opening 3.1 is refused: he does not own it and cannot read receivables.',
      'Rose sees the billing, claims and credit control KPIs and the reporting and tariff KPIs, but not treasury, payroll or procurement.',
    ],
  },
  // ── Data protection ──
  {
    id: 'DP-01', area: 'Data protection', tester: 'dpo', title: 'Access log shows who saw personal data',
    why: 'Every view of patient, employee or doctor data is accountable.',
    steps: ['Open Access log.', 'Filter on patient PT-7Q2K91.'],
    expected: ['The AR Officer’s statement view and the data request export are listed with who, when and how many records. Nobody can edit the log.'],
  },
  {
    id: 'DP-02', area: 'Data protection', tester: 'dpo', with: 'groupDpo', control: true, title: 'Legal holds need a second person to release',
    why: 'One officer cannot lift a hold and purge records.',
    steps: ['Open Retention & holds. Place a hold on report files for this company.', 'Try to Release it yourself.', 'As the group DPO, release it with a note.'],
    expected: ['Your own release is refused; the group DPO’s release is recorded with the note.'],
  },
  {
    id: 'DP-03', area: 'Data protection', tester: 'dpo', title: 'Answer an access request',
    why: 'Data subject requests meet their deadlines.',
    steps: ['Open Data requests and log a new ACCESS request for patient PT-3M8D20.', 'Try to close it as fulfilled.', 'Export Excel, then close it as fulfilled with a note of what was sent.'],
    expected: ['Closing as fulfilled is not possible before an export.', 'The export masks payment details; the export and the close appear in the history and the access log.'],
  },
  // ── Foreign exchange ──
  {
    id: 'FX-01', area: 'Foreign exchange', tester: 'controller', title: 'Approve the 30 November US dollar rate',
    why: 'Only rates a second person has approved are used to convert foreign-currency documents.',
    steps: ['Open General ledger → Exchange rates. Rates in use shows USD at 130.2800 dated 27 Nov 2026.', 'Under Awaiting approval, find USD 30 Nov 2026 at 130.5500 (entered by the Treasury Officer).', 'Sign in as the Treasury Officer and try to approve it.', 'Sign back in as the Finance Controller, tick it and choose Approve selected.'],
    expected: ['At step 3 the approval is refused.', 'After step 4, Rates in use shows USD 130.5500 dated 30 Nov 2026, and the rate moves to Rate history as APPROVED.'],
  },
  {
    id: 'FX-02', area: 'Foreign exchange', tester: 'arOfficer', title: 'Receive US dollars against a US dollar invoice',
    why: 'A foreign invoice is cleared at the rate it was booked at; the change in rate since then is a realised exchange gain or loss.',
    steps: ['Do FX-01 first.', 'Open Remittances → Record remittance. Payer Cigna Global Health (USD), bank reference CIGNA-SWIFT-90122, value date 30 Nov 2026, currency USD, amount 600.00.', 'Open items lists only the USD lines of NBO-INV-24233. Add an advice line for NBO-INV-24233 of 600.00 and choose Post and match.', 'Open the allocation journal from the remittance.'],
    expected: ['The remittance is ALLOCATED at rate 130.55: 1020 Bank - USD Account is debited USD 600 (KES 78,330).', 'The allocation credits 1110 Debtors - Private Insurers USD 600 at the invoice rate of 4 Nov (KES 77,874), and credits 4950 Realised Exchange Gains and Losses KES 456.00.', 'Receivables overview shows USD 520.00 still open for Cigna, listed apart from the shilling totals.'],
  },
  {
    id: 'FX-03', area: 'Foreign exchange', tester: 'checker', title: 'Approve the conversion of US dollars into shillings',
    why: 'A conversion between own accounts moves each account at the day’s rate; the difference from the bank’s deal is a realised gain or loss.',
    steps: ['Open Cash & bank → Bank entries & transfers. Transfer FXDEAL-1128 (EQ-USD → EQ-OPS, USD 1,000 → KES 130,950, 28 Nov) awaits approval.', 'Sign in as the Treasury Officer and try to approve it.', 'As the Chief Accountant, approve it and open its journal.'],
    expected: ['At step 2 the approval is refused.', 'The journal debits 1000 Bank - Operating KES 130,950 and credits 1020 Bank - USD Account USD 1,000 at the 27 Nov rate (KES 130,280).', 'Both legs pass through 1990 Foreign Exchange Clearing, which nets to zero; 4950 is credited KES 670.00.'],
  },
  {
    id: 'FX-04', area: 'Foreign exchange', tester: 'maker', with: 'checker', control: true, title: 'Revalue foreign-currency balances at 30 November',
    why: 'Month-end balances in foreign currency are restated at the closing rate, and the restatement reverses on the first day of the next month.',
    steps: ['Do FX-01 to FX-03 first.', 'Open General ledger → FX revaluation, as at 30 Nov 2026.', 'Check the exposure, then choose Prepare revaluation.', 'Try Approve & post as yourself.', 'Sign in as the Chief Accountant and choose Approve & post. Open both journals from the revaluation.'],
    expected: ['Exposure at 130.5500: 1020 USD 1,300 (difference +648.00), 1110 USD 520 (+395.20), 2000 Trade Creditors USD −9,600 (−10,656.00). Net −9,612.80. 1990 Foreign Exchange Clearing is not listed.', 'At step 4 the approval is refused: the preparer cannot approve.', 'The revaluation journal is dated 30 Nov, with the net to 4960 Unrealised Exchange Gains and Losses; its reversal is dated 1 Dec 2026.', 'Exposure as at 30 Nov now shows a net difference of 0.00.'],
  },
  {
    id: 'FX-05', area: 'Foreign exchange', tester: 'maker', control: true, title: 'No rate, no posting',
    why: 'A foreign-currency document is never converted at a guessed or stale rate.',
    steps: ['Open New journal, date 15 Oct 2026, currency EUR.', 'Enter 6100 Utilities debit 500 and 2300 Accrued Expenses credit 500, and save.'],
    expected: ['The journal is refused: no approved EUR rate on or in the 7 days before 15 Oct 2026 (EUR rates start on 2 Nov).'],
  },
  // ── Month-end close ──
  {
    id: 'CL-01', area: 'Month-end close', tester: 'controller', control: true, title: 'The close checklist shows what stops November closing',
    why: 'A month is closed only when the ledgers agree and every open item has been dealt with or knowingly accepted.',
    steps: ['Open Month-end close → Close checklist and choose 2026-11.', 'Open each item that needs attention.', 'Choose Soft close 2026-11 (it is disabled), then open Periods and choose Soft close on 2026-11.'],
    expected: [
      'Needing attention: the unposted journal “Reclass prepaid insurance”; AFD-1177 waiting with a match exception; the resent KMS 8902 invoice that was dead-lettered; bank and cash accounts not reconciled to 30 Nov; USD balances not revalued at 30 Nov; three PO lines (290,500) received and not invoiced; depreciation not posted (FA-000001 CT scanner, 100,000 for October and November); the asset register short of the ledger on 1600 by 1,242,624 (the ultrasound probes not yet capitalised); balance sheet reconciliations not reviewed (only 1500 Prepayments is reviewed; 1400 is not in the register). Cases already run (AP-01, CB-03, FX-04, FA-01 to FA-03) may have cleared some of these.',
      'Receivables, payables, payroll and doctors’ fund reconciliations pass: each control account agrees with its sub-ledger.',
      'Periods → Soft close is refused with a message naming the items that need attention.',
    ],
  },
  {
    id: 'CL-02', area: 'Month-end close', tester: 'maker', with: 'checker', control: true, title: 'Accrue goods received but not invoiced, with maker-checker',
    why: 'November’s costs must include what was received in November, even if the supplier has not invoiced yet, without counting it twice in the budget.',
    steps: [
      'Open Month-end close → Received not invoiced, period 2026-11.',
      'Check the lines, then choose Prepare accrual. Try Approve & post yourself.',
      'As the Chief Accountant, Approve & post ACR-000001, open the accrual journal and the reversal journal, then open Budget vs actual.',
    ],
    expected: [
      'Lines: PO-2001/1 Afya Diagnostics 100,000 (unless AFD-1177 has since been overridden and posted), PO-2003/1 haematology reagents 87,000 (60 received 26 Nov), PO-26-0311/1 IV giving sets 103,500; prices before VAT.',
      'The Accountant cannot approve. After approval: DR 6000 Medical Supplies / CR 2310 Goods and Services Received Not Invoiced, dated 30 Nov, and the mirror reversal dated 1 Dec.',
      'The checklist item Received-not-invoiced accrual now passes (Accrued by ACR-000001). The Actual column on Budget vs actual does not change: the goods already show as Received not invoiced.',
    ],
  },
  {
    id: 'CL-03', area: 'Month-end close', tester: 'controller', with: 'maker', control: true, title: 'Sign off what is carried forward, then soft-close November',
    why: 'Only the Finance Controller can accept an open item, always with a reason, and the acceptance covers the item exactly as it stood. Run this case last of the November cases.',
    steps: [
      'On the close checklist, open each item that still needs attention, type a reason (for example “Duplicate correctly refused” for the dead letter) and choose Sign off. Ask the Chief Accountant to try the same.',
      'As the Accountant, create and validate a new journal dated 20 Nov 2026 (6100 debit 1,000 / 2300 credit 1,000) without posting it. Back on the checklist, choose Re-check.',
      'Sign off Unposted journals again with a reason, then choose Soft close 2026-11. Look at Sign-off history.',
    ],
    expected: [
      'Signed-off items show who signed, when and why. The Chief Accountant cannot sign off.',
      'After the new journal, Unposted journals needs attention again and the earlier sign-off is shown as no longer counting, because the figures changed.',
      'November soft-closes. Sign-off history lists every sign-off, including the one that was superseded.',
    ],
  },
  {
    id: 'CL-04', area: 'Month-end close', tester: 'controller', title: 'Income statement and balance sheet',
    why: 'Management accounts come straight from the ledger, by facility and with comparatives, and the balance sheet balances.',
    steps: ['Open Month-end close → Income statement, period 2026-11, all facilities; then Nairobi only; then Kisumu only. Export PDF and Excel.', 'Open Balance sheet as at 30 Nov 2026 (compared with 31 Oct), then as at 1 Dec 2026. Export Excel.', 'Open Reports & packs and build a pack with Income statement and Balance sheet.'],
    expected: [
      'The income statement shows November next to October with the change; Nairobi and Kisumu add up to all facilities. November expenses include the ACR-000001 accrual.',
      'The balance sheet shows Balanced. At 30 Nov, 2310 Goods and Services Received Not Invoiced holds the accrual; at 1 Dec it is gone (reversed). Revenue less expenses shows as Accumulated surplus not yet closed to retained earnings.',
      'The files and the pack show the same figures as the screens.',
    ],
  },
  // ── Fixed assets ──
  {
    id: 'FA-01', area: 'Fixed assets', tester: 'maker', with: 'checker', control: true, title: 'Capitalise equipment from a supplier invoice, with maker-checker',
    why: 'Every asset in the ledger is on the register, once, at what was paid, and a second person agrees before it counts.',
    steps: [
      'Open Fixed assets → Asset register. Under Capitalise an asset choose Supplier invoice line and pick SHL-90311 line 1 (Ultrasound probe, 1600, 1,242,624 left).',
      'Category Medical equipment, description “Ultrasound probe 1”, cost 621,312, in service from 25 Oct 2026. Capitalise for approval, then try Approve yourself.',
      'Capitalise the second probe from the same line with cost 621,312.01, then with no cost (it defaults to what is left), in service from 25 Oct 2026.',
      'As the AP Officer, try to capitalise anything. As the Chief Accountant, approve both probes, then open Register vs ledger at 30 Nov 2026.',
    ],
    expected: [
      'The line is offered because the USD invoice posted 1,242,624 (9,600 at 129.44) to 1600 Medical Equipment.',
      'The Accountant cannot approve their own asset. 621,312.01 is refused: only 621,312 is left on the line.',
      'The AP Officer can see the register but cannot capitalise. After approval both probes are In use and no journal is posted: the cost is already on 1600 from the invoice date (20 Oct).',
      '1600 now agrees with the register (6,042,624 = CT scanner 4,800,000 + two probes).',
    ],
  },
  {
    id: 'FA-02', area: 'Fixed assets', tester: 'maker', with: 'checker', control: true, title: 'Move finished works from work in progress into buildings',
    why: 'Capital works build up in work in progress and become a building only when certified complete; the cost cannot be moved twice.',
    steps: [
      'Under Capitalise an asset choose Work in progress, facility NBO, from account 1650 Capital Work in Progress, category Buildings and improvements, description “Maternity theatre renovation phase 1”, cost 1,000,000.01, in service from 30 Nov 2026.',
      'Change the cost to 1,000,000 and capitalise. As the Chief Accountant approve it, then open the asset and its journal.',
      'Try to capitalise JBL-IPC-01 line 1 into Buildings as well, and approve it.',
    ],
    expected: [
      '1,000,000.01 is refused: 1650 holds 1,000,000 for Nairobi.',
      'The capitalisation journal is dated 30 Nov 2026: DR 1700 Buildings and Improvements 1,000,000 / CR 1650 Capital Work in Progress 1,000,000. 1650 is now nil for Nairobi.',
      'The second capitalisation is refused at approval: 1650 no longer holds the cost. Reject it with a reason.',
    ],
  },
  {
    id: 'FA-03', area: 'Fixed assets', tester: 'maker', with: 'checker', control: true, title: 'Run November depreciation, with maker-checker',
    why: 'Depreciation is charged every month on every asset in use, pro rata in the first month, and nobody posts their own run.',
    steps: [
      'Open Fixed assets → Depreciation, period 2026-11, and check the lines. Choose Prepare depreciation, then try Approve & post yourself.',
      'As the Chief Accountant, Approve & post DEP-000001 and open the journal. Open FA-000001 and look at the rest of its useful life.',
    ],
    expected: [
      'FA-000001 CT scanner 100,000 (1 Oct to 30 Nov, 2 months, catching up from the old system at 50,000 a month); each ultrasound probe 12,693.47 (2,338.27 for 25 to 31 Oct, 7/31 of a month, plus 10,355.20 for November); maternity theatre 138.89 (1 day of 240 months). Total 125,525.83.',
      'The Accountant cannot approve. The journal is dated 30 Nov: DR 6600 Depreciation / CR 1610 and 1710 accumulated depreciation, by facility and category.',
      'The CT scanner schedule continues at 50,000 a month to December 2031. The checklist item Depreciation posted passes for November.',
    ],
  },
  {
    id: 'FA-04', area: 'Fixed assets', tester: 'checker', with: 'maker', control: true, title: 'Transfer an asset to Kisumu and sell another',
    why: 'Assets follow the facility that uses them, and a sale shows its gain or loss after depreciation to the month before.',
    steps: [
      'Open Ultrasound probe 2 and transfer it to KSM on 1 Dec 2026 with a reason. Open the transfer journal.',
      'As the Accountant, open Ultrasound probe 1 and ask to dispose of it on 15 Dec 2026 for 500,000 received into the bank (default). Try to approve it yourself.',
      'As the Chief Accountant, Approve & post the disposal and open its journal.',
    ],
    expected: [
      'The transfer journal moves 621,312 of cost (1600) and 12,693.47 of depreciation (1610) from NBO to KSM, dated 1 Dec.',
      'The Accountant cannot approve their own disposal. Nothing is charged for December on the sold probe.',
      'The disposal journal dated 15 Dec: DR 1610 12,693.47, DR 1000 Bank 500,000, CR 1600 621,312 and DR 4970 Gain or Loss on Disposal of Assets 108,618.53 (a loss). The probe shows Disposed.',
    ],
  },
  {
    id: 'FA-05', area: 'Fixed assets', tester: 'controller', title: 'Register vs ledger, the close checklist and the register report',
    why: 'The register and the ledger tell the same story at every month end, and the auditors get it as a file.',
    steps: ['Open Fixed assets → Register vs ledger at 30 Nov 2026, then at 31 Dec 2026. Export PDF and Excel.', 'Open Month-end close → Close checklist for 2026-11 and 2026-12.', 'As the Accountant, post a journal of 1,500 straight to 1600 dated 20 Dec 2026 and re-check.'],
    expected: [
      'At 30 Nov every account agrees: 1600 6,042,624, 1610 1,775,386.94, 1700 1,000,000, 1710 138.89 (after FA-01 to FA-03). At 31 Dec the sold probe is gone from the register and the ledger alike.',
      'November: Depreciation posted and Asset register vs ledger pass. December: Depreciation needs attention until a December run is posted.',
      'After the stray journal, Asset register vs ledger needs attention with 1600 differing by 1,500. Reverse the journal to clear it.',
    ],
  },
  // ── Credit control ──
  {
    id: 'CC-01', area: 'Credit control', tester: 'creditManager', with: 'debtManager', control: true, title: 'A credit limit applies only after a second person approves it',
    why: 'Credit limits are set by one person and agreed by another, and each payer has a review date.',
    steps: ['As the Debt Manager, open Credit control → Credit accounts and find the AAR limit of 50,000 waiting for approval. Try Approve.', 'Sign in as Rose Credit Control Manager, open Credit accounts and try Reject with no note.', 'Approve the AAR limit.', 'Open AAR Insurance.'],
    expected: ['At step 1 the Debt Manager is refused: they may propose limits but not approve them.', 'Reject needs a note.', 'After approval AAR shows a 50,000 limit with review date 31 Mar 2027, and the review lists who proposed and who approved it.'],
  },
  {
    id: 'CC-02', area: 'Credit control', tester: 'creditManager', with: 'auditor', control: true, title: 'A payer over its limit is suspended and CliniTrack is told',
    why: 'Exposure is measured against the limit and ageing; a suspended account is sent to CliniTrack so new credit can be stopped at registration.',
    steps: ['Open Credit accounts. Look at the counts at the top, then at KPC (Kenya Pipeline Company) and MOH (Ministry of Health).', 'Choose Re-check all accounts.', 'As the Internal Auditor, open Audit trail and filter on CREDIT_STATUS_CHANGED.'],
    expected: ['Two accounts are Suspended: KPC, with 28,000 exposure against a 25,000 limit (112% used), and MOH, whose oldest item is over 90 days past due. SHA is On watch (over 60 days).', 'Re-checking changes nothing and adds no second notice.', 'The audit trail has one CREDIT_STATUS_CHANGED entry per account that changed, each from Active.'],
  },
  {
    id: 'CC-03', area: 'Credit control', tester: 'arOfficer', title: 'Reminder letters go once per step, by email or print',
    why: 'Statements at 30 days, reminders at 45 and 60, legal referral at 90; each item gets each step only once, and every dispatch is logged.',
    steps: ['Open Credit control → Letters. Open the SHA second reminder and read it.', 'Choose Run with today’s date.', 'Choose Print letters as PDF and open the file.', 'Look for letters to KPC or the Ministry of Health.'],
    expected: ['There are three letters: a statement each for SHA and AAR, and a second reminder to SHA for NBO-INV-24001 (over 60 days past due).', 'Running again produces no new letters for the same items.', 'The PDF has one page per letter and the letters move to Printed. If email is configured, letters to payers with an email address are sent instead and show Sent.', 'There are none: both have an open promise to pay, so their reminders are paused.'],
  },
  {
    id: 'CC-04', area: 'Credit control', tester: 'creditManager', with: 'debtManager', control: true, title: 'Change letter wording with a reason and keep the history',
    why: 'Letter wording is editable only by credit administrators, and every change is kept as a version.',
    steps: ['As the Debt Manager, open Credit control → Letter wording, change a word in the Second reminder and try Save as new version.', 'As Rose Credit Control Manager, add the line "Account reference: {{payer.code}}", give a reason and save.', 'Try adding {{patient.name}} and save.', 'Open version 1 from the history.'],
    expected: ['The Debt Manager is refused.', 'Version 2 is in use, showing Rose’s name and the reason.', 'Refused: patient.name is not an allowed placeholder.', 'Version 1 still shows the starting wording; letters made before the change keep it.'],
  },
  {
    id: 'CC-05', area: 'Credit control', tester: 'creditManager', with: 'debtManager', control: true, title: 'Approve a payment plan',
    why: 'Instalment plans are agreed by a second person within their approval limit, and pause reminders while kept.',
    steps: ['As the Debt Manager, open Credit control → Payment plans and try Approve on the Ministry of Health plan.', 'As Rose Credit Control Manager, approve it.', 'Try proposing a second plan for the Ministry of Health.'],
    expected: ['The Debt Manager is refused: they proposed it.', 'The plan becomes Active with its next instalment of 20,000 on 15 Jan 2027.', 'Refused: the debtor already has an active plan.'],
  },
  {
    id: 'CC-06', area: 'Credit control', tester: 'creditManager', with: 'checker', control: true, title: 'A large write-off needs two approvers',
    why: 'Write-offs above the threshold need a second, different approver (C6).',
    steps: ['As Rose, open Credit control → Credit rules and set "Write-offs above this amount" to 10,000. Save.', 'As the Debt Manager, open invoice NBO-INV-24150 (KPC) and request a write-off of 12,000 on the 22,000 laboratory line, with a reason.', 'As the Chief Accountant, open Write-offs & provisions, type a note and Approve.', 'Approve it again as the Chief Accountant, then as the Finance Controller.', 'Set the threshold back to 500,000.'],
    expected: ['After step 3 the request shows First approved, awaiting second approver; nothing is posted.', 'The Chief Accountant is refused the second approval; the Finance Controller’s approval posts the write-off journal.'],
  },
  // ── Treasury and cash ──
  {
    id: 'TR-01', area: 'Treasury and cash', tester: 'checker', with: 'maker', control: true, title: 'Change a rule in the treasury rules table with a second person',
    why: 'Float and voucher limits, the release threshold, the cashier tolerance and the longest payment plan are kept as dated versions; one person proposes a change, another approves it.',
    steps: ['As Amina Accountant, open Treasury → Treasury rules. Find "Petty cash vouchers needing approval" waiting at 1,500 from 1 Jan 2027 and try Approve.', 'As Brian Chief Accountant, open the same page, try Reject with no note, then Approve.', 'Look at "Cashier variance tolerance" and the history column.', 'As Amina, propose "Largest petty cash float" of 60,000 for Nairobi from today, then Withdraw it.'],
    expected: ['Amina is not offered Approve on her own change (only Withdraw); the server refuses it as well.', 'Reject needs a note. After approval the 1,500 change shows Approved from 1 Jan 2027, and today the value is still 2,000 (starting value).', 'The cashier tolerance shows 50 for NBO, set by Amina and approved by Brian.', 'The withdrawn change shows Cancelled and never took effect.'],
  },
  {
    id: 'TR-02', area: 'Treasury and cash', tester: 'controller', with: 'treasury', control: true, title: 'A payment run above the release threshold needs two signatories',
    why: 'Bank signatory matrix (C3): runs above 1,000,000 (base currency) need two different releasers; at or below it, one.',
    steps: ['As George Treasury Officer, open Treasury → Liquidity and find the run for Madison Medical Indemnity (MMI-2027-001) under Runs awaiting release. Open it.', 'Read the signature panel, then choose Sign release to bank again.', 'Sign in as Carol Finance Controller, open the same run and choose Sign release to bank.', 'As the Internal Auditor, open Audit trail and filter on PAYMENT_RELEASE_FIRST_SIGNATURE and AP_RUN_RELEASED.'],
    expected: ['The run (1,250,000) is Approved, shows George as the first signatory and "Waiting for a second signatory".', 'George is refused: ALREADY_SIGNED.', 'After Carol signs, the run moves to Executing with both names under the signatures and the payment instruction is issued.', 'Both entries are there; AP_RUN_RELEASED lists both signatories.'],
  },
  {
    id: 'TR-03', area: 'Treasury and cash', tester: 'treasury', title: 'Forecast accuracy matches a hand calculation (KPI 4.1)',
    why: 'Each Monday the 13-week forecast is frozen; accuracy = 100 − |actual − forecast| ÷ actual × 100, where actual is the book cash in the bank accounts at the end of that week.',
    steps: ['Open Treasury → Forecast accuracy. Note the Forecast and Actual for the week of 2 Nov 2026.', 'Open Reports → Trial balance as at 8 Nov 2026 and add up accounts 1000, 1010 and 1050.', 'Work out 100 − |actual − forecast| ÷ |actual| × 100 by hand. (Book cash is below zero in the UAT company because no opening bank balance was loaded; use the figures without their sign in the divisor.)', 'For November, add up the four weekly differences and the four actuals, all without sign, and work out 100 − total difference ÷ total actual × 100.', 'Choose Freeze with the date empty, then Freeze again.'],
    expected: ['The actual at step 1 equals the trial balance total at step 2.', 'The week’s accuracy equals the hand figure to two decimals.', 'The November accuracy equals the hand figure; Finance operations KPIs → 4.1 shows the same value for November.', 'The first freeze adds this week as Manual; the second is refused with ALREADY_FROZEN. Snapshots never change once frozen.'],
  },
  {
    id: 'TR-04', area: 'Treasury and cash', tester: 'checker', with: 'treasury', control: true, title: 'Petty cash: approve a voucher, replenish and count',
    why: 'Floats are capped by the rules table; vouchers above the threshold need approval; replenishment posts to the ledger once a second person approves; counts are recorded.',
    steps: ['As George, open Treasury → Petty cash → PC-NBO-OPD. Try to approve the 3,500 Nairobi Water voucher.', 'As Brian, approve it.', 'As Amina, choose Prepare replenishment. Try Approve and post as Amina.', 'As Brian, choose Approve and post and open the journal.', 'Look at the Position and Cash counts.'],
    expected: ['George cannot approve (no cash:approve, and he recorded it).', 'The voucher moves to Approved.', 'A replenishment of 5,550 is prepared; Amina is refused (SOD_VIOLATION).', 'The journal debits 6100 Utilities 4,350 and 6000 Medical Supplies 1,200 and credits 1000 Bank 5,550. The three vouchers show Replenished.', 'In the box is back to 20,000. The earlier count shows 17,900 against 17,950, 50 short, with George’s note and the witness.'],
  },
  {
    id: 'TR-05', area: 'Treasury and cash', tester: 'treasury', title: 'Balance cashier drawers and the M-PESA till',
    why: 'CliniTrack sends each cashier session’s closing totals; FinTrack compares the count with what was expected, the expected with the receipts it holds, and the till with the M-PESA statement.',
    steps: ['Open Treasury → Cashiers and tills with dates covering 1 Dec 2026.', 'Untick Exceptions only.', 'Look at the M-PESA and card tills table.', 'For Wanjiru’s session type "Cashier short; recovered from her float" and choose Reviewed.'],
    expected: ['Wanjiru Kamau (NBO) is an Exception: cash counted 4,300 against 4,500 expected, Short 200 (beyond the 50 tolerance); M-PESA 6,200 is OK; FinTrack holds matching receipts.', 'Otieno Ouma (KSM) shows Balanced.', 'NBO M-PESA on 1 Dec: counted 6,200, receipts 6,200, statement 6,000, Short by 200.', 'The session shows who reviewed it and the note; the audit trail has CASHIER_SESSION_REVIEWED.'],
  },
  {
    id: 'TR-06', area: 'Treasury and cash', tester: 'treasury', with: 'apOfficer', title: 'Plan the week’s payments and prepare the payables meeting',
    why: 'The priority list orders what is due (statutory, salaries, doctors, suppliers) against cash available; the payables pack shows what blocks payment.',
    steps: ['Open Treasury → Payment planning and set Week from to 30 Nov 2026.', 'Check the order of the list and the Fits column.', 'As Faith AP Officer, open Treasury → Payables meeting.', 'As the Finance Controller, run a management pack with Liquidity and runway, Cash forecast accuracy, Payment priority list and Payables meeting pack.'],
    expected: ['Cash available is book cash plus the week’s expected receipts; totals by category are shown.', 'Salaries come first (no statutory item falls due that week), then doctors, then suppliers; within a category the oldest due date first. UAT book cash is below zero, so nothing fits and the shortfall is the whole amount due plus the overdraft; once one payment does not fit, none below it is marked as fitting.', 'AFD-1177 appears under match exceptions (price), KMS-9015 under invoices on hold, and the PO-2003 reagent kits under goods received, not invoiced.', 'The pack has the four sections with the same figures as the screens.'],
  },
  // ── Reconciliation and reporting governance ──
  {
    id: 'GOV-01', area: 'Reconciliation and reporting governance', tester: 'controller', control: true, title: 'Name a preparer and a reviewer for every balance sheet account',
    why: 'Balance sheet reconciliation register (C4): every account with a balance has an owner, a different reviewer and a frequency.',
    steps: ['Open Month-end close → Reconciliation register.', 'Choose Add on 1400 VAT Input Recoverable, pick Amina Accountant as preparer and reviewer, and try to save.', 'Pick Brian Chief Accountant as reviewer, frequency Monthly, and Save.', 'As Amina Accountant, open the same page.'],
    expected: ['Every balance sheet account with a balance except 1400 is in the register (29 accounts): monthly, fixed asset accounts quarterly and equity yearly, each with Amina preparing and Brian reviewing. 1400 shows no entry.', 'Save stays disabled while the preparer and reviewer are the same person (the server refuses it too: SOD_VIOLATION).', '1400 is added and shows on Account reconciliations for November as Not started.', 'Amina sees the register but has no Add or Change buttons (period:manage is needed).'],
  },
  {
    id: 'GOV-02', area: 'Reconciliation and reporting governance', tester: 'maker', with: 'checker', control: true, title: 'Prepare and review a reconciliation; the ledger moving makes it stale',
    why: 'A reconciliation is prepared with nothing left unexplained and signed off by the named reviewer, never the preparer; a later posting to the period reopens the question.',
    steps: ['Open Month-end close → Account reconciliations, period 2026-11. Note the Reviewed count.', 'Open 1500 Prepayments (Reviewed) and read the support, the reconciling item and the attached schedule.', 'Open 2300 Accrued Expenses (Awaiting review). As Amina, look for a Review button. Then as Brian Chief Accountant choose Review and sign off.', 'Choose Start on 1100 Debtors - SHA as Amina. Read the supporting balance that is filled in.', 'Back on the list, as Brian approve and post the journal "Reclass prepaid insurance" (41,666.67, dated 18 Nov). Re-open Account reconciliations.'],
    expected: ['1 of 27 due accounts is reviewed (1500), 2300 is awaiting review and 1400 is Not in register; quarterly and yearly accounts are Not due in November.', 'Ledger 500,000.00, support 458,333.33 from the prepayment schedule, one item of 41,666.67, unexplained 0.00; reviewed by Brian.', 'Amina sees no Review button. After Brian signs, 2300 is Reviewed and the Reviewed count goes up by one.', 'The supporting balance is the receivables sub-ledger total, filled in automatically with its source; any difference to the ledger shows as unexplained.', '1500 shows Ledger moved (the ledger balance at 30 Nov is no longer what Brian reviewed); its detail page explains the late posting.'],
  },
  {
    id: 'GOV-03', area: 'Reconciliation and reporting governance', tester: 'controller', control: true, title: 'The close checklist waits for reviewed reconciliations',
    why: 'The 13th close checklist item (C4): a period cannot pass while a due account is unreviewed, unless the Finance Controller signs it off with a reason.',
    steps: ['Open Month-end close, period 2026-11, and expand Balance sheet reconciliations reviewed.', 'As Brian Chief Accountant, try to sign the item off.', 'As Carol, sign it off with the reason "Debtors and creditors reviewed in the December pack".'],
    expected: ['The item needs attention and lists each due account that is not reviewed, with its state.', 'Brian cannot sign off; only the Finance Controller can.', 'The item shows as Signed off with Carol\u2019s name and reason; it lapses if another reconciliation changes state.'],
  },
  {
    id: 'GOV-04', area: 'Reconciliation and reporting governance', tester: 'maker', with: 'checker', control: true, title: 'A large manual journal needs a supporting document',
    why: 'Supporting documents (C5): manual journals above 100,000 need an attachment before validation and approval. Each file is hashed; a changed file is refused.',
    steps: ['Open Journals and the posted journal "Opening balance: annual insurance prepaid". Download its attachment.', 'Create a manual journal dated 25 Nov 2026: 6100 debit 150,000 / 2300 credit 150,000. Choose Validate.', 'Attach a PDF in Supporting documents and choose Validate again.', 'As Brian, approve the journal, then try to remove Amina\u2019s attachment.', 'As Dan Internal Auditor, open Audit trail and filter on DOCUMENT_ATTACHED.'],
    expected: ['The PDF opens. The panel shows its size, who attached it and the start of its SHA-256 hash.', 'Validation is refused: SUPPORT_REQUIRED, with the total and the 100,000 threshold.', 'The journal validates.', 'Approval works. No Remove button shows for Brian; once approved, nobody can remove the support.', 'Each attachment is listed with the file name, hash and size.'],
  },
  {
    id: 'GOV-05', area: 'Reconciliation and reporting governance', tester: 'payrollAccountant', with: 'controller', control: true, title: 'Record statutory submissions on the compliance calendar (KPI 5.3)',
    why: 'Returns, payments and reports are tracked against their due dates with the acknowledgement attached; on-time share feeds KPI 5.3. Instalment tax is four 25% payments on 20 Apr, Jun, Sep and Dec.',
    steps: ['Open Compliance → Calendar with From 1 Nov 2026 and To 30 Nov 2026.', 'Choose the Affordable Housing Levy item for 2026-10. Try Record submission without an attachment.', 'Attach the acknowledgement, enter today\u2019s date and reference AHL-2026-10 and choose Record submission.', 'Set the range to 1 Jan 2027 – 31 Dec 2027 and look for Instalment tax.', 'As Carol, open Compliance → Obligations and change the instalment tax estimate to 6,000,000.'],
    expected: ['Six items are submitted (NSSF late, on 12 Nov), the housing levy is Overdue; Submitted on time shows 5 of 7 (71.43%).', 'Record submission is disabled until a file is attached (the server refuses it: EVIDENCE_REQUIRED).', 'The item shows Submitted late with Kevin\u2019s name, the reference and one document.', 'Four instalments of 1,200,000 each, due 20 Apr, 20 Jun, 20 Sep and 20 Dec 2027.', 'The four open instalments become 1,500,000 each.'],
  },
  {
    id: 'GOV-06', area: 'Reconciliation and reporting governance', tester: 'controller', with: 'maker', title: 'Licence renewals and the cash flow statement',
    why: 'Regulatory licences are reminded ahead of expiry and renewed with the new certificate; the cash flow statement (indirect method) ties to the movement in cash.',
    steps: ['Open Compliance → Licences. Choose the KMPDC hospital operating licence.', 'Try Record renewal with a new expiry a year on, without attaching anything. Attach a certificate and try again.', 'Open Reports → Cash flow statement, period 2026-11. Export PDF and Excel.', 'In "Where each balance sheet account goes", set 1510 Supplier Advances to Investing and look at the statement again.'],
    expected: ['KMPDC is Renewal due (inside its 60-day window); Carol, its owner, is emailed a reminder at the next compliance sweep (when the worker starts and every 6 hours); PPB shows one renewal; KNRA is Valid.', 'The first try is refused (attach the new certificate first); after attaching, the licence is Valid with the new expiry and the renewal is listed.', 'The statement shows operating, investing and financing sections, opening and closing cash, and Ties to cash with a difference of 0.00; both exports carry the same figures.', 'Supplier advances move from working capital to investing; the statement still ties to cash.'],
  },
  // ── Tariff governance ──
  {
    id: 'TAR-01', area: 'Tariff governance', tester: 'tariffManager', title: 'The chargemaster comes from CliniTrack and a checked import',
    why: 'CliniTrack owns the list of services; FinTrack holds their approved prices. A go-live import is checked row by row before anything is saved.',
    steps: ['Open Tariff → Chargemaster.', 'Open CONS-GP and read its prices. Open MAT-NVD (a package).', 'Choose Template under Import the chargemaster. Add a row with category SCAN and import the file.', 'Fix the category to IMAGING and import again.'],
    expected: ['10 services: 6 from CliniTrack and 4 from the go-live import; 7 have an approved price in force, XR-CHEST, PROC-SUTURE and THR-CS show No approved price.', 'CONS-GP has a cash price of 1,500, SHA 1,200 and SHA scheme SHA-INPATIENT 1,100, all from TCR-000001 and in force today. MAT-NVD lists 2 specialist consultations, 1 full blood count and 2 bed days.', 'The import is refused with the row and the reason ("category SCAN is not one of …"); nothing is saved.', 'The service is added with source Import.'],
  },
  {
    id: 'TAR-02', area: 'Tariff governance', tester: 'tariffManager', with: 'committee1', control: true, title: 'Item costs and staff cost rates behind the margin',
    why: 'Direct cost comes from the item cost list and staff cost rates per cadre. A rate is proposed by one person and approved by another.',
    steps: ['Open Tariff → Costs for pricing.', 'Propose a rate for cadre PHYSIO, Physiotherapist, 700 per hour from today.', 'Look for an Approve button on your own rate.', 'As Dr Grace, approve PHYSIO and RADIOGRAPHER.'],
    expected: ['Five item costs and four staff rates: GP, NURSE and LAB_TECH in force, RADIOGRAPHER awaiting approval.', 'The rate is listed as Awaiting approval.', 'There is no Approve button for Tina (tariff:manage cannot approve; the server refuses it).', 'Both rates show In force with Dr Grace as approver.'],
  },
  {
    id: 'TAR-03', area: 'Tariff governance', tester: 'tariffManager', with: 'committee1', control: true, title: 'A price change needs two different committee members',
    why: 'Prices change only through a change request with its margin, approved by at least two Tariff Committee members (rules table TARIFF_COMMITTEE_APPROVALS), never by the proposer. Approved prices are sent to CliniTrack.',
    steps: ['Open Tariff → Price changes and TCR-000003 Imaging prices (draft). Read the margin on XR-CHEST.', 'Remove the XR-CHEST line and add it again at 2,500 with two costs: Staff time GP 5 minutes, and Item SUTURE-KIT quantity 1 with no unit cost. Send it to the Tariff Committee.', 'As Dr Grace, open TCR-000003 and Approve. Check the chargemaster.', 'Approve again as Dr Grace.', 'As Peter, Approve.'],
    expected: ['Direct cost 150.00 (5 minutes of GP time at 1,800 per hour), margin 2,350.00 (94.00%).', 'The unit cost 650.00 comes from the item cost list; direct cost becomes 800.00. The request shows With the committee, 0 of 2.', 'One of two approvals; XR-CHEST still has no approved price.', 'Refused: ALREADY_DECIDED.', 'The request is Approved and Published to CliniTrack; XR-CHEST shows 2,500 from the start date (a week after the request was raised).'],
  },
  {
    id: 'TAR-04', area: 'Tariff governance', tester: 'committee2', control: true, title: 'A future price applies only from its date; rejection is final',
    why: 'A change takes effect only on its effective date and after committee approval (acceptance criterion).',
    steps: ['Open TCR-000002 Laboratory prices. Read who has approved and the start date.', 'Approve it as Peter.', 'Open the chargemaster and LAB-FBC.', 'As Tina, raise a new request for LAB-MAL at 50 from today and send it. As Dr Grace, Reject without a note, then with the note "Below cost".'],
    expected: ['Dr Grace has approved (1 of 2); the request starts 30 days from the build date and came from the Laboratory review.', 'The request is Approved and published.', 'LAB-FBC still costs 800 today; 900 is listed under Next change from its start date, and in the price history as Starts later.', 'Reject needs a note. With the note the request is Rejected and cannot be approved; LAB-MAL stays at 450.'],
  },
  {
    id: 'TAR-05', area: 'Tariff governance', tester: 'tariffOfficer', control: true, title: 'Billed prices that differ from the tariff are flagged the day they arrive',
    why: 'Post-update check: every CliniTrack invoice line with a service code, quantity and unit price is compared with the approved price for its payer, scheme and date. Differences are flagged, never credited automatically.',
    steps: ['Open Tariff → Billed price exceptions.', 'Choose the NBO-INV-25002 line and Accept the difference with a reason. Try the same as Dr Grace.', 'Open Finance operations → KPIs, 6.3 Tariff-related billing errors for this month.', 'Open Reports, run a pack with Billed prices that differ from the tariff and Tariff reviews and pending price changes.'],
    expected: ['Three open lines from today\u2019s invoices: NBO-INV-25002 CONS-GP billed 1,300 against the SHA-INPATIENT scheme price 1,100 (Above, +200), NBO-INV-25003 CONS-GP billed 1,400 to a patient against the cash price 1,500 (Below, −100), and ECG-12 Not in the chargemaster. NBO-INV-25001 matches and is not listed.', 'Tina’s team (tariff:manage) can settle it; Dr Grace cannot. The line shows Accepted with the reason.', 'The two invoices with a line above or below the tariff (NBO-INV-25002 and NBO-INV-25003) count against all invoices issued this month.', 'The pack shows the same lines and the review schedule with pending changes.'],
  },
  {
    id: 'TAR-06', area: 'Tariff governance', tester: 'tariffManager', title: 'Departmental tariff reviews (KPI 6.2) and coverage (KPI 6.1)',
    why: 'Each department’s prices are reviewed on a schedule; reviews done and overdue are tracked, and coverage shows services without an approved price.',
    steps: ['Open Tariff → Tariff reviews.', 'Choose the Pharmacy review and record it as No change.', 'Open Finance operations → KPIs and look at 6.1 Services with approved tariffs for this quarter.'],
    expected: ['Outpatient done on time, Laboratory done late with TCR-000002 linked, Pharmacy Overdue; Done on time shows 1 of 3.', 'Pharmacy shows Done late; overdue drops to 0.', '6.1 counts active services with an approved price in force at the period end; the drill-down lists the services without one.'],
  },
  // ── Data feeds from CliniTrack, PeopleTrack and SupplyTrack ──
  {
    id: 'FD-01', area: 'Data feeds', tester: 'arOfficer', title: 'Unbilled services and revenue leakage',
    why: 'CliniTrack sends what each department rendered and billed every day, with the services still unbilled. Revenue leaks where services are rendered and never billed.',
    steps: ['Open Receivables & claims → Unbilled services. Set the dates to 1 Nov 2026 and 30 Nov 2026.', 'Look at Rendered versus billed by department.', 'In Services not yet billed choose Cleared in range.'],
    expected: [
      'Billing completeness 99.29%: 1,970 of 1,984 services billed over 5 days at Nairobi and Kisumu. Rendered but not billed is the value gap for the month.',
      'Departments are listed lowest completeness first; Laboratory and Pharmacy are below 100%.',
      'ORD-1001, ORD-1002 and ORD-1005 show Billed with the date a later daily summary stopped listing them.',
    ],
  },
  {
    id: 'FD-02', area: 'Data feeds', tester: 'arOfficer', control: true, title: 'A root cause is needed on services unbilled too long',
    why: 'Every service still unbilled two days after it was rendered (the rules table sets the age) needs a recorded root cause, so leakage is explained and followed up.',
    steps: ['On Unbilled services keep Open selected.', 'Choose ORD-1003 Malaria rapid test. Pick Charge not captured, type a note shorter than five letters, then a full note, and Save the note.', 'Choose ORD-1004 Wound suturing and read its note.', 'Sign in as Irene Claims Officer and open the same page.'],
    expected: [
      'Three services are open: ORD-1003 and ORD-1004 are old enough to need a note, ORD-1006 (rendered yesterday) is not yet due. Need a root cause shows 1 (ORD-1004 already has one).',
      'Save stays unavailable until a cause is chosen and the note is long enough. After saving, ORD-1003 shows Charge not captured and Need a root cause drops to 0. The Audit trail shows UNBILLED_ROOT_CAUSE_NOTED.',
      'ORD-1004 shows Clinical notes pending with Hassan AR Officer\u2019s note.',
      'Irene can read the report but has no Save the note form (it needs ar:manage).',
    ],
  },
  {
    id: 'FD-03', area: 'Data feeds', tester: 'claimsOfficer', with: 'controller', title: 'Claims time bar: unclaimed invoices nearing the payer\u2019s deadline',
    why: 'Each payer accepts a claim only within a number of days of the invoice date. Invoices not yet claimed are listed before the deadline passes.',
    steps: ['Open Receivables & claims → Claims time bar.', 'Look at Submission windows.', 'As the Finance Controller, set MOH to 120 days and Save. Reload the page.'],
    expected: [
      'NBO-INV-26010 (AAR, 60-day window) shows Deadline near, five days from the day the UAT company was built; NBO-INV-30101 (AAR, 6 Oct) is near or past depending on the day. NBO-INV-24150 (KPC) and NBO-INV-24131 (Jubilee) show Past deadline. Claimed invoices are not listed.',
      'SHA 90, AAR 60, Jubilee 75 and KPC 90 days; Irene sees the windows but cannot change them.',
      'NBO-INV-24166 (MOH, 18 May) now shows Past deadline too, and Payers with no window set drops by one.',
    ],
  },
  {
    id: 'FD-04', area: 'Data feeds', tester: 'controller', title: 'KPIs from CliniTrack times and rejection reasons (1.1, 1.3, 2.1, 6.3)',
    why: 'The new CliniTrack fields complete the billing and claims KPIs: billing completeness, sign-off to invoice, discharge to clean-claim dispatch and price-mismatch rejections.',
    steps: ['Open Performance → Finance operations KPIs and choose period 2026-11 for 1.1 Billing completeness (monthly).', 'Open 1.3 Time from service to invoice for 2026-11.', 'Open 2.1 Claims submission turnaround (monthly) for 2026-11.', 'Open 6.3 Tariff-related billing errors for 2026-11.'],
    expected: [
      '1.1 is 99.29% (1,970 of 1,984), amber against at least 99.5%, with the departments behind it.',
      '1.3 is 2.00 hours over 3 invoices: NBO-INV-26002 took 3.50 hours from sign-off to invoice.',
      '2.1 is 24.33 hours over 3 claims: AAR-C-57002 took 40.00 hours from discharge to dispatch.',
      '6.3 is 10.00%: 1 of the 10 invoices issued in November, NBO-INV-26002, whose consultation line AAR rejected for a price mismatch (1,000).',
    ],
  },
  {
    id: 'FD-05', area: 'Data feeds', tester: 'controller', title: 'KPIs from PeopleTrack and SupplyTrack (7.1, 7.2, 8.3)',
    why: 'PeopleTrack now sends the salary date and the value of corrections; SupplyTrack sends monthly stock-out counts for essential items.',
    steps: ['Open 7.1 Payroll accuracy rate for 2026-10.', 'Open 7.2 Payroll paid on time for 2026-10.', 'Open 8.3 Inventory stock-out rate for 2026-11, then choose the Kisumu facility.'],
    expected: [
      '7.1 is 99.69%: the 2,500 HR corrected before approving PT-NBO-2026-10 counts as a discrepancy against its 819,400 gross.',
      '7.2 is 100%: PT-NBO-2026-10 was paid in full by its salary date, 28 Oct 2026.',
      '8.3 is 1.11% (6 stock-outs of 540 essential items requested), listing Amoxicillin 500 mg first. Kisumu alone is 1.67% (2 of 120).',
    ],
  },
  {
    id: 'BK-01', area: 'Banking links', tester: 'controller', with: 'treasury', control: true, title: 'See the bank and M-PESA connections; only an approver changes them',
    why: 'Released runs go to the bank through the connection of the account they pay from. Credentials are encrypted, never shown again, and only someone with cash approval can change a connection.',
    steps: ['Open Cash & bank → Bank connections.', 'Choose EQ-OPS, then MPESA-PB.', 'On MPESA-PB type a new Consumer secret and Save, then clear the field.', 'Ask the Treasury Officer to open the same page and choose MPESA-PB.', 'Open Audit trail and filter on BANK_CONNECTION.'],
    expected: [
      'EQ-OPS is connected to Equity Bank (stub) and MPESA-PB to M-PESA (Daraja); both show Sandbox.',
      'MPESA-PB shows B2C short code 600981, paybill 400200 and the credentials held by name only (Consumer key, Consumer secret, Security credential); no value is shown anywhere.',
      'The Treasury Officer sees the connection but no Change the connection form and no Register paybill URLs button.',
      'The audit trail has BANK_CONNECTION_CREATED for both and BANK_CONNECTION_UPDATED listing consumerSecret as changed, without its value.',
    ],
  },
  {
    id: 'BK-02', area: 'Banking links', tester: 'treasury', title: 'Send a released supplier run to Equity Bank and follow the results',
    why: 'The run goes to the bank as payment instructions; nothing is posted until the bank reports each payment, and then the same postings happen as when a result is typed in by hand.',
    steps: ['Open Payables → Payment runs and open the released run for Crown Healthcare Kenya and Surgipharm Ltd (see the build log for its number).', 'In Bank link choose Send to bank.', 'Open Cash & bank → Bank connections, choose EQ-OPS and choose Check payments now.', 'Open the run again.'],
    expected: [
      'After sending: "Sent 2: 2 accepted, 0 refused"; both payments show Awaiting result and both run items are still PENDING. Sending again sends nothing.',
      'Check payments now reports 2 checked, 1 paid, 1 failed, 2 applied.',
      'Crown Healthcare (CHK-27001, 23,200) is PAID with an FT receipt number and a journal: DR AP control, CR Equity operating account. The invoice is settled.',
      'Surgipharm (SPH-27002, 11,600) is FAILED: Beneficiary account closed. Nothing was posted for it and the invoice can go on a later run. The run is COMPLETED.',
    ],
  },
  {
    id: 'BK-03', area: 'Banking links', tester: 'treasury', title: 'Fetch the Equity statement and see it match',
    why: 'The bank link also brings the statement in, so what the bank paid is reconciled without a file upload.',
    steps: ['After BK-02, open Bank connections, choose EQ-OPS and choose Fetch statement.', 'Open Cash & bank → Bank statements and open the new statement.', 'Choose Fetch statement again.'],
    expected: ['A statement EQ-<from>-<to> is imported from the day after the last EQ-OPS statement to today, with one line: −23,200 to vault:…S-CHK with the FT receipt number.', 'The line is matched to the Crown Healthcare payment automatically; opening balance is the previous closing balance.', 'The second fetch is refused: statements are already in up to today.'],
  },
  {
    id: 'BK-04', area: 'Banking links', tester: 'treasury', title: 'M-PESA paybill payments and their receipts',
    why: 'Daraja tells FinTrack about every paybill payment as it happens; each should have a CliniTrack receipt (with its own receipt number) carrying the M-PESA code as its payment reference. Needs the Daraja sandbox or test double (see the UAT README).',
    steps: ['Open Cash & bank → M-PESA paybill with today’s date.', 'Tick Only those without a matching receipt.'],
    expected: ['Three payments today totalling 7,500: one Receipted (2,500), one No receipt (1,800) and one Amount differs (3,200 paid, receipt 3,000).', 'Payer numbers show masked (2547••••5678); the account number column shows what the payer typed (PT-…).', 'With the tick only the 1,800 and 3,200 payments remain: Not receipted 5,000.'],
  },
  {
    id: 'BK-05', area: 'Banking links', tester: 'treasury', title: 'Pay the November M-PESA run through Daraja',
    why: 'Salaries paid by M-PESA go out as B2C payments; each result comes back by itself and is posted once. M-PESA moves whole shillings only, so FinTrack rounds each payout down and posts the cents to payroll rounding.',
    steps: ['Run this instead of the manual results in PR-03: release the November M-PESA pay run, then in Bank link choose Send to bank.', 'Wait a few seconds and refresh the page.'],
    expected: ['Each employee is accepted and, after the result arrives, PAID with an M-PESA receipt. Net pay with cents is sent rounded down (35,832.50 goes as 35,832) and the employee’s net pay shows fully paid.', 'Result files show one BANK-… file per arrival with its journal (DR net salaries payable, CR M-PESA with the whole shillings, CR Payroll rounding 4980 with the cents).', 'Access log shows the decryption of payee numbers with purpose "Pay run sent to M-PESA (Daraja)".'],
  },
  {
    id: 'BK-06', area: 'Banking links', tester: 'controller', title: 'M-PESA go-live checks',
    why: 'A Daraja connection must not pay real salaries until Safaricom’s production settings are right; FinTrack lists what is missing and refuses production until the required checks pass.',
    steps: ['Open Cash & bank → Bank connections and choose MPESA-PB.', 'Read Go-live checks, then choose Test sign-in and callback address.', 'In Change the connection pick Production and Save.', 'Choose EQ-OPS, pick Production and Save.'],
    expected: ['In the sandbox the checks show Ready; the security credential shows a warning when it is not an encrypted value.', 'The test shows Daraja accepting the consumer key and secret, and FinTrack answering at its public address; the audit trail has BANK_CONNECTION_TESTED.', 'Production is refused with "Not ready for production:" and the reasons (the plain security credential, and DARAJA_BASE_URL pointing at the test double). The connection stays in the sandbox.', 'EQ-OPS is refused: the Equity Bank stub never goes to production.'],
  },
  // ── Finance intelligence ──
  {
    id: 'FI-01', area: 'Finance intelligence', tester: 'controller', title: 'Dashboard and an analysis that agrees with the ledger',
    why: 'Management figures come from the ledger, and nothing is analysed until what was read agrees with it.',
    steps: ['Open Finance intelligence → Intelligence dashboard; the month is November 2026.', 'Compare revenue and expenditure with the income statement for November 2026.', 'Open Analyses & officers and choose the analysis as of 30 Nov 2026.'],
    expected: ['All sections show: findings, revenue and expenditure, liquidity, cash flow, collections, budgets, ageing and departments.', 'The two figures are the same.', 'Budget, Cash flow and Anomalies are Done and every total agrees with the ledger. The notes say which checks have too little history.'],
  },
  {
    id: 'FI-02', area: 'Finance intelligence', tester: 'maker', control: true, title: 'You cannot investigate your own work',
    why: 'A finding must be looked into by someone who had no part in the records.',
    steps: ['As Amina, open Finance intelligence → Findings and choose the category Duplicate transaction.', 'Open "Manual journal may be posted twice" and follow both source transactions.', 'Look for a button to take the finding.'],
    expected: ['Two journals of 45,000 dated 12 and 17 November, both "Ward income posted to other services, moved".', 'The page says someone else must investigate, and there is no button.'],
  },
  {
    id: 'FI-03', area: 'Finance intelligence', tester: 'controller', with: 'auditor', title: 'High-risk finding closed by two people',
    why: 'One person’s word is not enough to close a high-risk finding.',
    steps: ['Open the finding about VH-UTIL Utilities, take it and start investigating.', 'Choose Explained, write what you found, and send it for review.', 'Look for a way to accept it yourself.', 'As the Internal Auditor, open the same finding.'],
    expected: ['The evidence shows the budget, what is spent, ordered and requested, and the overrun of 293,300.', 'The finding is Awaiting review, and you cannot accept your own conclusion.', 'The auditor reads the finding and its history and has no buttons.'],
  },
  {
    id: 'FI-04', area: 'Finance intelligence', tester: 'feesAccountant', with: 'checker', title: 'A proposed correction is only a draft',
    why: 'The agent recommends; people post.',
    steps: ['As Lucy, open the duplicate journal finding from FI-02.', 'Under Proposed correction choose a journal date in an open period and Create draft.', 'Open the draft journal and compare the trial balance for 4060 and 4090 before and after.'],
    expected: ['The proposal reverses the second journal: 4060 debit 45,000 and 4090 credit 45,000.', 'The journal is a Draft in Lucy’s name; balances do not change until it is validated, approved and posted by the usual people.'],
  },
  {
    id: 'FI-05', area: 'Finance intelligence', tester: 'apOfficer', control: true, title: 'People see only what they may read',
    why: 'Intelligence must not become a way around permissions.',
    steps: ['As the AP Officer, open the Intelligence dashboard.', 'Open Findings with every status.'],
    expected: ['Payables and budgets show; cash, receivables and collections do not.', 'No finding about cash, receivables or payroll is listed.'],
  },
  // ── Users and access ──
  {
    id: 'AC-01', area: 'Users and access', tester: 'controller', with: 'admin', control: true, title: 'Approve a new starter’s role',
    why: 'Nobody gets access on one person’s say-so: one person asks, another approves.',
    steps: ['As the System Administrator, open Users & access, find Wanjiru New AP Officer and note that she has no roles yet.', 'Sign in as the Finance Controller and open Access approvals.', 'Find "Grant AP Officer" for Wanjiru New AP Officer, read the reason and choose Approve.', 'As the System Administrator, open Users & access and choose your own name. Try Ask for a role for yourself.'],
    expected: ['After step 3 the request moves to Decided as APPROVED and Wanjiru shows AP Officer for the UAT company.', 'At step 4 the request is refused: nobody may ask for a change to their own access.', 'The Audit trail shows ACCESS_REQUESTED and ACCESS_APPROVED with both names.'],
  },
  {
    id: 'AC-02', area: 'Users and access', tester: 'controller', control: true, title: 'Conflicting roles are flagged before approval',
    why: 'Separation of duties: the same person should not both enter and release payments.',
    steps: ['Open Access approvals and find "Grant Treasury Officer" for Faith AP Officer.', 'Read the warning under the reason.', 'Type a note (e.g. "Use a second Treasury Officer instead") and choose Reject.'],
    expected: ['The request shows "Conflicts with AP Officer" and why.', 'Reject is only possible with a note; the request moves to Decided as REJECTED and Faith keeps only AP Officer.'],
  },
  {
    id: 'AC-03', area: 'Users and access', tester: 'admin', with: 'controller', title: 'Disable a leaver at once and review access',
    why: 'A leaver loses access the moment they leave; getting it back needs approval.',
    steps: ['Open Users & access and choose Peter Leaver.', 'Enter a reason (e.g. "Left the organisation on 30 Nov") and choose Disable now.', 'Choose Ask to enable with a reason, then as the Finance Controller reject it with a note on Access approvals.', 'Back on Users & access, choose Access review (CSV) and open the file.'],
    expected: ['Peter shows as Disabled straight away and any open sessions are ended.', 'Enabling waits for the Finance Controller; after the rejection Peter stays disabled.', 'The CSV lists every person with their roles, scope, last sign-in and status, ready for the periodic access review.'],
  },
  // ── Cross-cutting ──
  {
    id: 'X-01', area: 'Access and audit', tester: 'apOfficer', control: true, title: 'Each role can do only its own job',
    why: 'Separation of duties is enforced by the system, not by habit.',
    steps: ['As the AP Officer, open Journals, open "Reclass prepaid insurance" (if not yet approved) and try Approve.', 'As the Internal Auditor, try any action button (e.g. Approve on a pending budget revision).'],
    expected: ['Both are refused with a "missing permission" message; nothing changes.'],
  },
  {
    id: 'X-02', area: 'Access and audit', tester: 'auditor', title: 'Audit trail is complete and untampered',
    why: 'Every approval is attributable and the trail cannot be altered.',
    steps: ['Open Audit trail and look at the entries made during these tests.', 'Check the chain status shown at the top of the page.'],
    expected: ['Each approval in these tests appears with the person and time.', 'The chain is reported as intact.'],
  },
  {
    id: 'X-03', area: 'Access and audit', tester: 'auditor', title: 'Trace a posting to its source and back',
    why: 'Every source event links to its journals.',
    steps: ['Open Integration, open CliniTrack invoice NBO-INV-24001, then its journal.', 'From the journal, go back to the source event.'],
    expected: ['The link works both ways; reruns never created a second journal.'],
  },
  {
    id: 'X-04', area: 'Access and audit', tester: 'controller', with: 'auditor', control: true, title: 'Sign in and out with SynergyOne',
    why: 'Everyone signs in with their SynergyOne account; FinTrack decides what they may do, and a disabled or signed-out session stops at once.',
    steps: ['Run this once SynergyOne Identity is connected to the UAT environment (the sign-in page then shows Continue with SynergyOne ID enabled).', 'Sign out. Open Cash position, choose Continue with SynergyOne ID and sign in with your SynergyOne account.', 'Use the Sign out button at the top right, then use the browser Back button.', 'Ask someone with a SynergyOne account but no FinTrack user to try to sign in.', 'As the Internal Auditor, open Audit trail and filter on SIGN_IN, SIGN_OUT and SIGN_IN_REFUSED.'],
    expected: ['After step 2 you land on Cash position with the Finance Controller menus; no password is entered in FinTrack.', 'After step 3 you are on the sign-in page and Back does not show FinTrack data.', 'At step 4 the person sees "You do not have a FinTrack account" and gets no access.', 'Step 5 shows each sign-in, sign-out and the refusal with its reason.'],
  },
];

export const SIGN_OFF: { area: string; checks: string[]; signer: string }[] = [
  { area: 'General ledger and close', checks: ['GL-01 to GL-06 passed', 'Chart of accounts and mappings reviewed', 'Period-close procedure agreed'], signer: 'Chief Accountant' },
  { area: 'Accounts payable', checks: ['AP-01 to AP-09 passed', 'Match tolerances agreed (assumptions A-AP-*)', 'Payment authority matrix agreed'], signer: 'Finance Controller' },
  { area: 'Receivables and claims', checks: ['AR-01 to AR-10 passed', 'Provision matrix and write-off limits agreed', 'Payer file layouts and upload rules agreed (A-ARU-01 to A-ARU-08)'], signer: 'Debt Manager / Claims Manager' },
  { area: 'Payroll liabilities', checks: ['PR-01 to PR-06 passed', 'Component-to-account mapping agreed with HR'], signer: 'Payroll Accountant / Chief Accountant' },
  { area: "Doctors' fees", checks: ['DR-01 to DR-04 passed', 'Contract models and advance limits agreed with the medical advisory committee'], signer: 'Finance Controller' },
  { area: 'Budgets and vote heads', checks: ['BG-01 to BG-04 passed', 'Vote-head mapping and allocation rules agreed'], signer: 'Finance Controller' },
  { area: 'Cash and bank', checks: ['CB-01 to CB-05 passed', 'Bank statement formats confirmed with each bank'], signer: 'Treasury Officer' },
  { area: 'Foreign exchange', checks: ['FX-01 to FX-05 passed', 'Source of daily rates and the maximum rate age agreed (A-FX-*)', 'Revaluation scope agreed with the auditors'], signer: 'Chief Accountant / Treasury Officer' },
  { area: 'Month-end close', checks: ['CL-01 to CL-04 passed', 'Close checklist items and who may sign them off agreed (A-CLOSE-01 to A-CLOSE-03)', 'Received-not-invoiced accrual basis agreed with the auditors (A-CLOSE-04)'], signer: 'Finance Controller' },
  { area: 'Fixed assets', checks: ['FA-01 to FA-05 passed', 'Asset categories, useful lives and the capitalisation threshold agreed (A-FA-01, A-FA-02)', 'Depreciation, disposal and transfer rules agreed with the auditors (A-FA-03 to A-FA-06)'], signer: 'Chief Accountant / Finance Controller' },
  { area: 'Performance and reports', checks: ['KP-01, KP-02, RP-01, RP-02 passed', 'KPI targets and weights signed off (A-KPI-*)'], signer: 'Finance Controller' },
  { area: 'Finance operations KPIs', checks: ['FO-01 to FO-03 passed', 'KPI definitions, default targets and amber bands agreed (A-FOP-01 to A-FOP-04)', 'Owners named for every KPI that has data'], signer: 'Finance Controller / Chief Accountant' },
  { area: 'Credit control', checks: ['CC-01 to CC-06 passed', 'Status thresholds, escalation days and the large write-off threshold agreed (A-CC-*)', 'Letter wording approved, including any legal wording'], signer: 'Credit Control Manager / Finance Controller' },
  { area: 'Treasury and cash', checks: ['TR-01 to TR-06 passed', 'Rules table starting values agreed: release threshold, float and voucher limits, cashier tolerance (A-TR-*)', 'Signatories for payment and salary runs confirmed with the bank mandate'], signer: 'Treasury Manager / Finance Controller' },
  { area: 'Reconciliation and reporting governance', checks: ['GOV-01 to GOV-06 passed', 'Register owners, reviewers and frequencies agreed; support threshold for manual journals and document retention agreed (A-GOV-*)', 'Compliance calendar and due dates confirmed by finance and the tax adviser (A-GOV-05)'], signer: 'Finance Controller' },
  { area: 'Data feeds', checks: ['FD-01 to FD-05 passed', 'Unbilled note age and time-bar warning days agreed in the rules table (A-FEED-*)', 'Submission windows confirmed with each payer', 'CliniTrack, PeopleTrack and SupplyTrack confirm they send the Increment 26 fields and events'], signer: 'Billing Manager / Claims Manager / Finance Controller' },
  { area: 'Banking links', checks: ['BK-01 to BK-06 passed', 'Who may change a connection agreed (cash approvers)', 'Daraja production short codes, initiator and callback addresses confirmed with Safaricom (A-BANK-*)', 'Equity Bank API access requested; the stub replaced before go-live'], signer: 'Treasury Manager / Finance Controller' },
  { area: 'Finance intelligence', checks: ['FI-01 to FI-05 passed', 'Smallest finding worth raising and lowest cash balance set in the rules table (A-FI-01, A-FI-02)', 'An officer named for each area', 'Data Protection Officer’s decision on the language model recorded (A-FI-07)'], signer: 'Finance Controller' },
  { area: 'Tariff governance', checks: ['TAR-01 to TAR-06 passed', 'Committee size, price tolerance and review frequencies agreed (A-TAR-*)', 'CliniTrack confirms it sends service codes, quantities and unit prices on invoice lines and applies published prices'], signer: 'Tariff & Costing Manager / Finance Controller' },
  { area: 'Data protection', checks: ['DP-01 to DP-03 passed', 'Retention periods and request deadlines confirmed by counsel (A-DP-*)'], signer: 'Data Protection Officer' },
  { area: 'Users and access', checks: ['AC-01 to AC-03 passed', 'Role conflicts list and who approves access agreed (A-ACC-*)', 'Joiner, mover and leaver procedure agreed with HR (docs/runbook.md)'], signer: 'Finance Controller' },
  { area: 'Access, audit and go-live', checks: ['X-01 to X-04 passed', 'SynergyOne client registration and user emails confirmed (A-SSO-01, A-SSO-03)', 'All Fail results fixed and re-tested, or accepted in writing', 'Runbook go-live checklist complete (docs/runbook.md)'], signer: 'Finance Director' },
];
