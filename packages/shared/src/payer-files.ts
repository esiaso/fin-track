import { d, Decimal } from './money';
import { parseBankAmount, parseBankDate } from './bank';

/**
 * Payer files: remittance advices and claim status statements from SHA and private insurers, uploaded as CSV or
 * Excel. Payers do not share one layout, so columns are found by their heading (case, spacing and punctuation are
 * ignored) against a list of the names payers are known to use; FinTrack's own template uses the first name of each.
 * Columns that are not listed (patient name, member number, diagnosis...) are ignored and never stored.
 */
export const PAYER_FILE_KINDS = ['REMITTANCE', 'CLAIM_STATUS'] as const;
export type PayerFileKind = (typeof PAYER_FILE_KINDS)[number];

export interface PayerFileColumn {
  key: string;
  /** Template heading first, then the other headings accepted. */
  names: string[];
  required: boolean;
  type: 'text' | 'date' | 'amount' | 'currency' | 'status';
  help: string;
  example: [string, string];
}

const REF = ['payment reference', 'payment ref', 'eft reference', 'eft ref', 'eft no', 'eft number', 'cheque number', 'cheque no', 'voucher number', 'voucher no', 'payment voucher', 'pv number', 'pv no', 'batch number', 'batch no', 'remittance number', 'remittance no', 'remittance reference', 'transaction reference', 'bank reference'];
const PAY_DATE = ['payment date', 'paid date', 'date paid', 'value date', 'remittance date', 'eft date', 'cheque date', 'transaction date'];
const INVOICE = ['invoice number', 'invoice no', 'invoice', 'invoice ref', 'invoice reference', 'bill number', 'bill no', 'provider invoice number', 'provider invoice no', 'facility invoice number', 'hospital invoice number', 'provider reference', 'provider ref'];
const CLAIM = ['claim number', 'claim no', 'claim id', 'claim ref', 'claim reference', 'claim code', 'sha claim number', 'sha claim no', 'sha claim id', 'payer claim number'];
const LINE = ['line id', 'invoice line id', 'service line id', 'clinitrack line id'];
const CLAIMED = ['amount claimed', 'claimed amount', 'claim amount', 'billed amount', 'amount billed', 'gross amount', 'invoice amount'];
const APPROVED = ['amount approved', 'approved amount', 'amount accepted', 'accepted amount', 'allowed amount', 'amount allowed', 'payable amount', 'amount payable'];
const REJECTED = ['amount rejected', 'rejected amount', 'amount disallowed', 'disallowed amount', 'declined amount', 'amount declined', 'deduction', 'deductions', 'amount deducted'];
const PAID = ['amount paid', 'paid amount', 'net paid', 'net amount paid', 'net payment', 'payment amount', 'amount remitted', 'remitted amount', 'net amount'];
const REASON_CODE = ['reason code', 'rejection code', 'decline code', 'disallowance code', 'remark code'];
const REASON = ['reason', 'rejection reason', 'decline reason', 'disallowance reason', 'remarks', 'comments', 'comment', 'narration'];
const CURRENCY = ['currency', 'currency code', 'ccy'];

export const PAYER_FILE_COLUMNS: Record<PayerFileKind, PayerFileColumn[]> = {
  REMITTANCE: [
    { key: 'paymentReference', names: REF, required: true, type: 'text', help: 'The payer\'s EFT, cheque or voucher number. Rows with the same reference and date make one remittance.', example: ['EFT-2026-11-0042', 'EFT-2026-11-0042'] },
    { key: 'paymentDate', names: PAY_DATE, required: true, type: 'date', help: 'Date the money reached the bank. YYYY-MM-DD or DD/MM/YYYY.', example: ['2026-11-28', '2026-11-28'] },
    { key: 'currency', names: CURRENCY, required: false, type: 'currency', help: 'Three-letter code. Blank means the company\'s base currency.', example: ['KES', 'KES'] },
    { key: 'invoiceNumber', names: INVOICE, required: true, type: 'text', help: 'The hospital invoice number as billed to the payer.', example: ['INV-NBO-000123', 'INV-NBO-000124'] },
    { key: 'claimNumber', names: CLAIM, required: false, type: 'text', help: 'The claim number. Helps when one invoice was claimed more than once.', example: ['CLM-000123', 'CLM-000124'] },
    { key: 'lineId', names: LINE, required: false, type: 'text', help: 'Optional. The invoice line the payment is for, when the payer pays line by line.', example: ['', ''] },
    { key: 'claimedAmount', names: CLAIMED, required: false, type: 'amount', help: 'Optional. What was claimed, for reference.', example: ['12000.00', '8500.00'] },
    { key: 'approvedAmount', names: APPROVED, required: false, type: 'amount', help: 'Optional. What the payer accepted. Recorded as the claim decision if the claim has none yet.', example: ['12000.00', '6000.00'] },
    { key: 'rejectedAmount', names: REJECTED, required: false, type: 'amount', help: 'Optional. What the payer disallowed. It stays open on the invoice for follow-up.', example: ['0', '2500.00'] },
    { key: 'paidAmount', names: PAID, required: true, type: 'amount', help: 'What was paid against this invoice in this payment. 0 is allowed for a fully rejected invoice.', example: ['12000.00', '6000.00'] },
    { key: 'reasonCode', names: REASON_CODE, required: false, type: 'text', help: 'Optional. The payer\'s rejection or deduction code.', example: ['', 'R07'] },
    { key: 'reason', names: REASON, required: false, type: 'text', help: 'Optional. The payer\'s explanation. Do not put patient details here.', example: ['', 'Tariff above contracted rate'] },
  ],
  CLAIM_STATUS: [
    { key: 'claimNumber', names: CLAIM, required: true, type: 'text', help: 'The claim number as submitted.', example: ['CLM-000125', 'CLM-000126'] },
    { key: 'invoiceNumber', names: INVOICE, required: false, type: 'text', help: 'Optional. Checked against the claim\'s invoice.', example: ['INV-NBO-000125', 'INV-NBO-000126'] },
    { key: 'status', names: ['status', 'claim status', 'decision', 'outcome', 'adjudication status', 'state'], required: true, type: 'status', help: 'Approved, Partially approved, Rejected, Queried, Acknowledged or Closed (payer wording such as Accepted, Declined, Pended is understood).', example: ['Approved', 'Rejected'] },
    { key: 'statusDate', names: ['status date', 'decision date', 'adjudication date', 'adjudicated date', 'date', 'processed date', 'date processed', 'review date'], required: true, type: 'date', help: 'Date of the payer\'s decision. YYYY-MM-DD or DD/MM/YYYY.', example: ['2026-11-20', '2026-11-21'] },
    { key: 'lineId', names: LINE, required: false, type: 'text', help: 'Optional. For a decision on one invoice line. Leave blank for the whole claim.', example: ['', ''] },
    { key: 'approvedAmount', names: APPROVED, required: false, type: 'amount', help: 'Accepted amount. Needed for Partially approved; blank on Approved means the full claim.', example: ['9800.00', ''] },
    { key: 'rejectedAmount', names: REJECTED, required: false, type: 'amount', help: 'Disallowed amount. Blank on Rejected means the full claim.', example: ['', ''] },
    { key: 'reasonCode', names: REASON_CODE, required: false, type: 'text', help: 'Optional. The payer\'s rejection or query code.', example: ['', 'R12'] },
    { key: 'reason', names: REASON, required: false, type: 'text', help: 'Optional. The payer\'s note. Do not put patient details here.', example: ['', 'Pre-authorisation missing'] },
    { key: 'payerReference', names: ['payer reference', 'payer ref', 'batch number', 'batch no', 'adjudication reference', 'reference'], required: false, type: 'text', help: 'Optional. The payer\'s own reference for the decision or batch.', example: ['SHA-ADJ-7781', 'SHA-ADJ-7781'] },
  ],
};

export type PayerStatus = 'ACKNOWLEDGED' | 'QUERIED' | 'APPROVED' | 'PARTIALLY_APPROVED' | 'REJECTED' | 'CLOSED';

const STATUS_WORDS: [PayerStatus, string[]][] = [
  ['PARTIALLY_APPROVED', ['partially approved', 'partial approval', 'partially accepted', 'part approved', 'part paid', 'partially paid', 'partial', 'partially settled']],
  ['APPROVED', ['approved', 'accepted', 'fully approved', 'passed', 'paid', 'settled', 'payable', 'adjudicated']],
  ['REJECTED', ['rejected', 'declined', 'denied', 'disallowed', 'not payable', 'repudiated']],
  ['QUERIED', ['queried', 'query', 'pended', 'pending information', 'returned', 'returned to provider', 'more information required', 'information requested', 'info requested']],
  ['ACKNOWLEDGED', ['acknowledged', 'received', 'submitted', 'pending', 'in review', 'under review', 'processing', 'in progress', 'vetting', 'under vetting']],
  ['CLOSED', ['closed', 'cancelled', 'canceled', 'withdrawn', 'void', 'voided']],
];

const norm = (s: string) => s.trim().toLowerCase().replace(/[_./#:\-()]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Payer wording to FinTrack claim status, or null when not recognised. */
export function payerStatus(word: string): PayerStatus | null {
  const w = norm(word);
  for (const [s, words] of STATUS_WORDS) if (words.includes(w)) return s;
  return null;
}

export interface PayerFileRow {
  /** Row number in the file (1-based, counting the heading row), as the user sees it in Excel. */
  rowNo: number;
  values: Record<string, string | null>;
  errors: string[];
}

export interface ParsedPayerFile {
  kind: PayerFileKind;
  headerRow: number;
  /** Column key to the heading it was found under. */
  mapped: Record<string, string>;
  /** Headings present in the file that were ignored. */
  ignored: string[];
  rows: PayerFileRow[];
}

export class PayerFileError extends Error {}

export const PAYER_FILE_MAX_ROWS = 5000;

/**
 * Turn the cells of a sheet into typed rows. The heading row is the first one (in the first 20) that holds every
 * required column; anything above it (a payer banner, a facility name) is skipped. Values are checked here:
 * dates are normalised to YYYY-MM-DD, amounts to plain decimals (negative amounts are refused), statuses to FinTrack's.
 */
export function parsePayerFile(kind: PayerFileKind, cells: string[][]): ParsedPayerFile {
  const cols = PAYER_FILE_COLUMNS[kind];
  const find = (header: string[]) => {
    const h = header.map((x) => norm(x ?? ''));
    const idx: Record<string, number> = {};
    const used = new Set<number>();
    for (const c of cols) {
      // The earliest name wins, so "invoice number" beats a bare "invoice" if both are present.
      for (const n of c.names) {
        const i = h.findIndex((x, j) => x === n && !used.has(j));
        if (i >= 0) { idx[c.key] = i; used.add(i); break; }
      }
    }
    return idx;
  };
  let hi = -1;
  let idx: Record<string, number> = {};
  for (let i = 0; i < Math.min(cells.length, 20); i++) {
    const x = find(cells[i]);
    if (cols.filter((c) => c.required).every((c) => x[c.key] !== undefined)) { hi = i; idx = x; break; }
  }
  if (hi < 0) {
    const need = cols.filter((c) => c.required).map((c) => `"${c.names[0]}"`).join(', ');
    throw new PayerFileError(`No heading row found. The file needs columns for ${need} (download the template for the accepted names).`);
  }
  const header = cells[hi];
  const usedIdx = new Set(Object.values(idx));
  const out: ParsedPayerFile = {
    kind,
    headerRow: hi + 1,
    mapped: Object.fromEntries(Object.entries(idx).map(([k, i]) => [k, header[i].trim()])),
    ignored: header.map((h, i) => (usedIdx.has(i) || !h.trim() ? null : h.trim())).filter((x): x is string => !!x),
    rows: [],
  };
  for (let r = hi + 1; r < cells.length; r++) {
    const raw = cells[r];
    if (!raw.some((x) => (x ?? '').trim())) continue;
    // A totals line at the foot of a payer statement is not a row.
    const first = (raw[idx[cols[0].key]] ?? '').trim();
    const isTotal = (x: string | undefined) => /^(grand |sub ?)?totals?:?$/i.test((x ?? '').trim());
    if (isTotal(first) || (!first && raw.some(isTotal))) continue;
    const row: PayerFileRow = { rowNo: r + 1, values: {}, errors: [] };
    for (const c of cols) {
      const v = idx[c.key] === undefined ? '' : (raw[idx[c.key]] ?? '').trim();
      if (!v) {
        row.values[c.key] = null;
        if (c.required) row.errors.push(`${titleCase(c.names[0])} is blank`);
        continue;
      }
      if (c.type === 'date') {
        const dt = parseBankDate(v);
        if (!dt) row.errors.push(`${titleCase(c.names[0])} "${v}" is not a date`);
        row.values[c.key] = dt;
      } else if (c.type === 'amount') {
        const a = parseBankAmount(v);
        if (!a) row.errors.push(`${titleCase(c.names[0])} "${v}" is not an amount`);
        else if (a.isNegative()) row.errors.push(`${titleCase(c.names[0])} ${v} is negative`);
        row.values[c.key] = a && !a.isNegative() ? a.toFixed(4) : null;
      } else if (c.type === 'currency') {
        const ccy = v.toUpperCase();
        if (!/^[A-Z]{3}$/.test(ccy)) row.errors.push(`${titleCase(c.names[0])} "${v}" is not a currency code`);
        row.values[c.key] = ccy;
      } else if (c.type === 'status') {
        const s = payerStatus(v);
        if (!s) row.errors.push(`Status "${v}" is not recognised`);
        row.values[c.key] = s;
      } else {
        row.values[c.key] = v.slice(0, 200);
      }
    }
    if (kind === 'REMITTANCE') checkRemittanceRow(row);
    else checkClaimStatusRow(row);
    out.rows.push(row);
    if (out.rows.length > PAYER_FILE_MAX_ROWS) throw new PayerFileError(`The file has more than ${PAYER_FILE_MAX_ROWS} rows; split it into smaller files.`);
  }
  if (!out.rows.length) throw new PayerFileError('The file has a heading row but no data rows.');
  return out;
}

const amt = (v: string | null | undefined): Decimal | null => (v ? d(v) : null);

function checkRemittanceRow(row: PayerFileRow) {
  const v = row.values;
  const claimed = amt(v.claimedAmount);
  const approved = amt(v.approvedAmount);
  const rejected = amt(v.rejectedAmount);
  const paid = amt(v.paidAmount);
  if (paid && approved && paid.gt(approved)) row.errors.push(`Amount paid ${paid.toFixed(2)} is more than amount approved ${approved.toFixed(2)}`);
  if (claimed && approved && rejected && approved.plus(rejected).gt(claimed)) row.errors.push(`Approved plus rejected (${approved.plus(rejected).toFixed(2)}) is more than amount claimed ${claimed.toFixed(2)}`);
  if (paid?.isZero() && !rejected?.gt(0)) row.errors.push('Amount paid is 0 with nothing rejected');
}

function checkClaimStatusRow(row: PayerFileRow) {
  const v = row.values;
  const approved = amt(v.approvedAmount);
  const rejected = amt(v.rejectedAmount);
  if (v.status === 'PARTIALLY_APPROVED' && !approved && !rejected) row.errors.push('Partially approved needs the amount approved or the amount rejected');
  if (v.status === 'REJECTED' && approved?.gt(0)) row.errors.push('Rejected with an amount approved; use Partially approved');
  if (v.status && !['APPROVED', 'PARTIALLY_APPROVED', 'REJECTED'].includes(v.status) && (approved || rejected)) row.errors.push(`Amounts are only read with an approval or rejection, not with ${v.status.toLowerCase().replace('_', ' ')}`);
}

/** Template sheet: headings, two example rows. */
export function payerFileTemplate(kind: PayerFileKind): string[][] {
  const cols = PAYER_FILE_COLUMNS[kind];
  return [cols.map((c) => titleCase(c.names[0])), cols.map((c) => c.example[0]), cols.map((c) => c.example[1])];
}

/** Notes sheet: one line per column. */
export function payerFileTemplateNotes(kind: PayerFileKind): string[][] {
  return [['Column', 'Required', 'What to put', 'Other headings accepted'], ...PAYER_FILE_COLUMNS[kind].map((c) => [titleCase(c.names[0]), c.required ? 'Yes' : 'No', c.help, c.names.slice(1).map(titleCase).join(', ')])];
}

const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
export function toCsv(rows: string[][]): string {
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function titleCase(s: string) {
  return s.replace(/\b(id|eft|sha|pv)\b/g, (x) => x.toUpperCase()).replace(/^./, (c) => c.toUpperCase());
}

/**
 * Spread a claim-level decision over the claim's lines, oldest line first: approved amounts fill each line up to
 * what was claimed on it, then rejected amounts fill what is left. A line that gets neither stays undecided.
 */
export function spreadDecision(lines: { id: string; claimed: string }[], approved: string, rejected: string): { id: string; approved: string; rejected: string }[] {
  let a = d(approved);
  let r = d(rejected);
  return lines.map((l) => {
    const claimed = d(l.claimed);
    const ap = Decimal.min(a, claimed);
    a = a.minus(ap);
    const rj = Decimal.min(r, claimed.minus(ap));
    r = r.minus(rj);
    return { id: l.id, approved: ap.toFixed(4), rejected: rj.toFixed(4) };
  });
}
