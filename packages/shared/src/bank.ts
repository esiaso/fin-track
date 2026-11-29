import { d, Decimal } from './money';

/**
 * Bank statement parsing and statement-to-ledger matching. Pure functions: no I/O, decimal-safe.
 *
 * Sign convention everywhere: a statement amount is positive for money into the account (a credit on the bank's
 * statement) and negative for money out. A GL amount is debit - credit on the bank account. A deposit is therefore
 * +100 on both sides and a payment -100 on both sides.
 */

export type StatementFormat = 'CSV' | 'MPESA_CSV' | 'MT940' | 'JSON';

export interface ParsedLine {
  date: string;
  valueDate?: string | null;
  amount: Decimal;
  reference: string | null;
  description: string;
  counterparty?: string | null;
  bankTxnId?: string | null;
  /** Running balance after this line, when the bank provides it. */
  balance?: Decimal | null;
}

export interface ParsedStatement {
  format: StatementFormat;
  statementRef: string | null;
  accountNo: string | null;
  currency: string | null;
  periodFrom: string | null;
  periodTo: string | null;
  openingBalance: Decimal | null;
  closingBalance: Decimal | null;
  lines: ParsedLine[];
}

export class StatementParseError extends Error {
  constructor(message: string, public readonly line?: number) {
    super(line ? `Line ${line}: ${message}` : message);
  }
}

// ───────────── primitives ─────────────

/** RFC 4180 CSV (quoted fields, doubled quotes, CRLF). Also accepts ';' or tab when the header uses it. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep = [',', ';', '\t'].map((c) => [c, firstLine.split(c).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === sep) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const MONTHS: Record<string, number> = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const pad = (n: number) => String(n).padStart(2, '0');
function ymd(y: number, m: number, dd: number): string | null {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, dd));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== dd) return null;
  return `${y}-${pad(m)}-${pad(dd)}`;
}

/** Dates as banks write them: 2026-11-30, 30/11/2026, 30-11-2026, 30.11.2026, 30-Nov-2026, 30 Nov 2026; time is dropped. Day-first. */
export function parseBankDate(s: string): string | null {
  const t = s.trim().toUpperCase();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})/.exec(t);
  if (m) return ymd(+m[3], +m[2], +m[1]);
  m = /^(\d{1,2})[-/ ]([A-Z]{3})[A-Z]*[-/ ,]+(\d{2,4})/.exec(t);
  if (m && MONTHS[m[2]]) return ymd(+m[3], MONTHS[m[2]], +m[1]);
  return null;
}

/** Amounts: "1,234.50", "-1234.5", "(100.00)", "100.00 DR", "100.00CR", "KES 1,000". Blank or "-" is null. */
export function parseBankAmount(s: string | null | undefined): Decimal | null {
  if (s === null || s === undefined) return null;
  let t = s.trim().toUpperCase().replace(/^[A-Z]{3}\s+/, '');
  if (!t || t === '-' || t === '—') return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  const suffix = /\s*(DR|CR|D|C)$/.exec(t);
  if (suffix) { if (suffix[1].startsWith('D')) neg = !neg; t = t.slice(0, suffix.index); }
  t = t.replace(/[,\s]/g, '');
  if (!/^[-+]?\d+(\.\d+)?$/.test(t)) return null;
  const v = d(t);
  return neg ? v.negated() : v;
}

// ───────────── CSV and M-PESA ─────────────

const COLS: Record<string, string[]> = {
  date: ['date', 'transaction date', 'txn date', 'posting date', 'booking date', 'completion time', 'trans date', 'tran date'],
  valueDate: ['value date', 'valuedate'],
  description: ['description', 'narrative', 'narration', 'details', 'particulars', 'transaction details', 'remarks'],
  reference: ['reference', 'ref', 'ref no', 'reference number', 'cheque no', 'cheque number', 'chq no', 'receipt no.', 'receipt no', 'transaction id', 'customer reference'],
  bankTxnId: ['bank reference', 'bank ref', 'transaction reference', 'trn ref'],
  debit: ['debit', 'debits', 'withdrawal', 'withdrawals', 'withdrawn', 'paid out', 'money out', 'dr'],
  credit: ['credit', 'credits', 'deposit', 'deposits', 'paid in', 'money in', 'cr'],
  amount: ['amount', 'transaction amount', 'signed amount'],
  balance: ['balance', 'running balance', 'ledger balance', 'book balance'],
  counterparty: ['counterparty', 'other party info', 'payee', 'beneficiary', 'party'],
  status: ['transaction status', 'status'],
};

function columnIndex(header: string[]) {
  const h = header.map((x) => x.trim().toLowerCase().replace(/\s+/g, ' '));
  const idx: Record<string, number> = {};
  for (const [k, names] of Object.entries(COLS)) {
    const i = h.findIndex((x) => names.includes(x));
    if (i >= 0) idx[k] = i;
  }
  return idx;
}

/**
 * A bank CSV export or a Safaricom M-PESA organisation statement. The header row is found by its column names
 * (rows above it, such as an account banner, are skipped). M-PESA rows that are not "Completed" are ignored, and a
 * statement listed newest-first is put back into date order.
 */
export function parseCsvStatement(text: string, format: 'CSV' | 'MPESA_CSV' = 'CSV'): ParsedStatement {
  const rows = parseCsv(text);
  const hi = rows.findIndex((r) => {
    const ix = columnIndex(r);
    return ix.date !== undefined && (ix.amount !== undefined || ix.debit !== undefined || ix.credit !== undefined);
  });
  if (hi < 0) throw new StatementParseError('No header row with a date column and an amount (or debit/credit) column');
  const ix = columnIndex(rows[hi]);
  const cell = (r: string[], k: string) => (ix[k] === undefined ? '' : (r[ix[k]] ?? '').trim());
  const lines: ParsedLine[] = [];
  for (let n = hi + 1; n < rows.length; n++) {
    const r = rows[n];
    const rowNo = n + 1;
    if (r.every((x) => !x.trim())) continue;
    const status = cell(r, 'status');
    if (format === 'MPESA_CSV' && status && status.toLowerCase() !== 'completed') continue;
    const rawDate = cell(r, 'date');
    const date = parseBankDate(rawDate);
    if (!date) {
      // trailing totals / footer rows have no date
      if (!rawDate || /total|closing|opening|balance/i.test(r.join(' '))) continue;
      throw new StatementParseError(`Unreadable date "${rawDate}"`, rowNo);
    }
    let amount: Decimal | null;
    if (ix.amount !== undefined) amount = parseBankAmount(cell(r, 'amount'));
    else {
      const dr = parseBankAmount(cell(r, 'debit'));
      const cr = parseBankAmount(cell(r, 'credit'));
      if (dr && cr && !dr.isZero() && !cr.isZero()) throw new StatementParseError('Both debit and credit are filled', rowNo);
      amount = cr && !cr.isZero() ? cr.abs() : dr && !dr.isZero() ? dr.abs().negated() : dr || cr ? d(0) : null;
    }
    if (amount === null) throw new StatementParseError('No amount', rowNo);
    const vd = cell(r, 'valueDate');
    lines.push({
      date,
      valueDate: vd ? parseBankDate(vd) : null,
      amount,
      reference: cell(r, 'reference') || null,
      description: cell(r, 'description') || cell(r, 'reference') || '(no description)',
      counterparty: cell(r, 'counterparty') || null,
      bankTxnId: cell(r, 'bankTxnId') || (format === 'MPESA_CSV' ? cell(r, 'reference') || null : null),
      balance: parseBankAmount(cell(r, 'balance')),
    });
  }
  if (lines.length > 1 && lines[0].date > lines[lines.length - 1].date) lines.reverse();
  return { format, statementRef: null, accountNo: null, currency: null, periodFrom: null, periodTo: null, openingBalance: null, closingBalance: null, lines };
}

// ───────────── MT940 ─────────────

const mtAmount = (s: string) => d(s.replace(',', '.').replace(/\.$/, ''));
const mtDate = (yymmdd: string) => ymd(2000 + +yymmdd.slice(0, 2), +yymmdd.slice(2, 4), +yymmdd.slice(4, 6));

/**
 * SWIFT MT940 customer statement: :20: reference, :25: account, :28C: statement number, :60F:/:60M: opening,
 * :61: statement lines (with :86: information), :62F:/:62M: closing. One statement per call; when a file holds several
 * (continuation pages), they are joined: the first opening and the last closing are kept.
 */
export function parseMt940(text: string): ParsedStatement {
  const body = text.replace(/\r/g, '').replace(/^\{1:[^}]*\}(\{2:[^}]*\})?(\{3:[^}]*\})?\{4:\n?/m, '').replace(/\n?-\}.*$/s, '');
  const tags: { tag: string; value: string }[] = [];
  for (const raw of body.split('\n')) {
    const m = /^:(\d{2}[A-Z]?):(.*)$/.exec(raw);
    if (m) tags.push({ tag: m[1], value: m[2] });
    else if (tags.length && raw.trim() && raw.trim() !== '-') tags[tags.length - 1].value += '\n' + raw;
  }
  if (!tags.some((t) => t.tag === '61' || t.tag.startsWith('60'))) throw new StatementParseError('Not an MT940 statement (no :60: or :61: tags)');
  const st: ParsedStatement = { format: 'MT940', statementRef: null, accountNo: null, currency: null, periodFrom: null, periodTo: null, openingBalance: null, closingBalance: null, lines: [] };
  let stmtNo: string | null = null;
  for (const { tag, value } of tags) {
    if (tag === '20' && !st.statementRef) st.statementRef = value.trim();
    else if (tag === '25' && !st.accountNo) st.accountNo = value.trim();
    else if (tag === '28C' && !stmtNo) stmtNo = value.trim();
    else if (tag.startsWith('60')) {
      const m = /^([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(value.trim());
      if (!m) throw new StatementParseError(`Bad :${tag}: opening balance "${value}"`);
      if (st.openingBalance === null) {
        const v = mtAmount(m[4]);
        st.openingBalance = m[1] === 'D' ? v.negated() : v;
        st.currency = m[3];
        st.periodFrom = mtDate(m[2]);
      }
    } else if (tag.startsWith('62')) {
      const m = /^([CD])(\d{6})([A-Z]{3})([\d,]+)/.exec(value.trim());
      if (!m) throw new StatementParseError(`Bad :${tag}: closing balance "${value}"`);
      const v = mtAmount(m[4]);
      st.closingBalance = m[1] === 'D' ? v.negated() : v;
      st.periodTo = mtDate(m[2]);
    } else if (tag === '61') {
      const first = value.split('\n')[0];
      const m = /^(\d{6})(\d{4})?(R?[CD])([A-Z])?([\d,]+)([NSF][A-Z0-9]{3})([^/\n]*)(?:\/\/([^\n]*))?/.exec(first);
      if (!m) throw new StatementParseError(`Bad :61: line "${first}"`);
      const date = mtDate(m[1]);
      if (!date) throw new StatementParseError(`Bad :61: date "${m[1]}"`);
      let entry: string | null = null;
      if (m[2]) {
        // entry (booking) date MMDD: same year as the value date, or the adjacent one across a year end
        const vy = +date.slice(0, 4);
        const mm = +m[2].slice(0, 2);
        const vm = +date.slice(5, 7);
        const y = vm === 12 && mm === 1 ? vy + 1 : vm === 1 && mm === 12 ? vy - 1 : vy;
        entry = ymd(y, mm, +m[2].slice(2, 4));
      }
      const v = mtAmount(m[5]);
      // C = credit (in), D = debit (out); RC/RD are reversals of a credit/debit
      const sign = m[3] === 'C' || m[3] === 'RD' ? 1 : -1;
      const extra = value.split('\n').slice(1).join(' ').trim();
      const ref = m[7].trim();
      st.lines.push({
        date: entry ?? date,
        valueDate: date,
        amount: sign > 0 ? v : v.negated(),
        reference: ref && ref !== 'NONREF' ? ref : null,
        bankTxnId: m[8]?.trim() || null,
        description: extra,
      });
    } else if (tag === '86' && st.lines.length) {
      const last = st.lines[st.lines.length - 1];
      const info = value.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
      last.description = last.description ? `${last.description} ${info}` : info;
    }
  }
  for (const l of st.lines) if (!l.description) l.description = l.reference ?? '(no description)';
  if (stmtNo && st.statementRef) st.statementRef = `${st.statementRef}/${stmtNo}`;
  return st;
}

export function parseStatement(format: StatementFormat, content: string): ParsedStatement {
  if (format === 'MT940') return parseMt940(content);
  if (format === 'CSV' || format === 'MPESA_CSV') return parseCsvStatement(content, format);
  throw new StatementParseError(`Format ${format} is not a text file format`);
}

/**
 * Fill opening/closing/period from running balances and line dates where the file did not state them, then check the
 * statement adds up: opening + lines = closing, and every running balance follows from the one before.
 */
export function completeStatement(st: ParsedStatement, given: { openingBalance?: string | null; closingBalance?: string | null; periodFrom?: string | null; periodTo?: string | null } = {}) {
  const errors: string[] = [];
  const out: ParsedStatement = { ...st, lines: st.lines.map((l) => ({ ...l })) };
  if (given.openingBalance != null && given.openingBalance !== '') out.openingBalance = d(given.openingBalance);
  if (given.closingBalance != null && given.closingBalance !== '') out.closingBalance = d(given.closingBalance);
  if (given.periodFrom) out.periodFrom = given.periodFrom;
  if (given.periodTo) out.periodTo = given.periodTo;
  const first = out.lines[0];
  const last = out.lines[out.lines.length - 1];
  if (out.openingBalance === null && first?.balance) out.openingBalance = first.balance.minus(first.amount);
  if (out.closingBalance === null && last?.balance) out.closingBalance = last.balance;
  if (!out.periodFrom && first) out.periodFrom = out.lines.reduce((m, l) => (l.date < m ? l.date : m), first.date);
  if (!out.periodTo && last) out.periodTo = out.lines.reduce((m, l) => (l.date > m ? l.date : m), last.date);
  if (out.openingBalance === null) errors.push('Opening balance is missing: give it, or import a file with a running balance');
  if (out.closingBalance === null) errors.push('Closing balance is missing: give it, or import a file with a running balance');
  if (!out.periodFrom || !out.periodTo) errors.push('Statement period is missing');
  if (out.periodFrom && out.periodTo && out.periodFrom > out.periodTo) errors.push('Statement period ends before it starts');
  let run = out.openingBalance ?? d(0);
  out.lines.forEach((l, i) => {
    run = run.plus(l.amount);
    if (l.balance && out.openingBalance !== null && !l.balance.eq(run)) errors.push(`Line ${i + 1}: running balance ${l.balance.toFixed(2)} does not follow (expected ${run.toFixed(2)})`);
    if (out.periodFrom && out.periodTo && (l.date < out.periodFrom || l.date > out.periodTo)) errors.push(`Line ${i + 1}: dated ${l.date}, outside the statement period`);
  });
  if (out.openingBalance !== null && out.closingBalance !== null && !run.eq(out.closingBalance)) {
    errors.push(`Opening ${out.openingBalance.toFixed(2)} plus lines ${run.minus(out.openingBalance).toFixed(2)} does not equal closing ${out.closingBalance.toFixed(2)}`);
  }
  return { statement: out, errors: [...new Set(errors)].slice(0, 20) };
}

// ───────────── matching ─────────────

export interface MatchSide {
  id: string;
  date: string; // YYYY-MM-DD
  amount: Decimal;
  text: string;
}

export type MatchRuleKind = 'REFERENCE' | 'GROUP' | 'AMOUNT_DATE';
export interface MatchRuleConfig {
  id?: string;
  kind: MatchRuleKind;
  dateWindowDays: number;
  /** Confirmed straight away; otherwise proposed for a person to confirm. */
  autoConfirm: boolean;
}
export interface MatchProposal {
  statementIds: string[];
  glIds: string[];
  kind: MatchRuleKind;
  ruleId?: string;
  confirmed: boolean;
  /** Token that tied the two sides, if any. */
  key?: string;
}

/**
 * Reference tokens of a text: words of at least 5 characters that contain a digit, upper-cased with dashes removed,
 * so "PR-000123" on the ledger meets "PR000123" on the statement. Dates in yyyymmdd form are dropped.
 */
export function refTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toUpperCase().split(/[^A-Z0-9-]+/)) {
    const t = w.replace(/-/g, '');
    if (t.length >= 5 && /\d/.test(t) && !/^(19|20)\d{6}$/.test(t)) out.add(t);
  }
  return out;
}

const dayNo = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);
const within = (a: string, b: string, days: number) => Math.abs(dayNo(a) - dayNo(b)) <= days;
const sum = (xs: MatchSide[]) => xs.reduce((a, x) => a.plus(x.amount), d(0));

/**
 * Propose matches between unmatched statement lines and unmatched GL bank lines. Rules run in the order given; each
 * item is used once. Amounts must agree exactly; nothing is ever matched on a "close enough" amount.
 *
 * REFERENCE: one statement line to one GL line with the same amount, a shared reference token and dates in the window.
 * GROUP: one statement line to several GL lines sharing a token whose amounts add up (a bulk payment-run debit), or
 *        several statement lines to one GL line (individual M-PESA payouts of one posted run).
 * AMOUNT_DATE: same amount within the window, when that pair is the only candidate either way.
 * Ambiguity is never resolved by guessing: two equally good candidates leave both sides for a person.
 */
export function proposeMatches(statement: MatchSide[], gl: MatchSide[], rules: MatchRuleConfig[]): MatchProposal[] {
  const usedS = new Set<string>();
  const usedG = new Set<string>();
  const tokS = new Map(statement.map((s) => [s.id, refTokens(s.text)]));
  const tokG = new Map(gl.map((g) => [g.id, refTokens(g.text)]));
  const out: MatchProposal[] = [];
  const S = [...statement].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const G = [...gl].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const shares = (a: Set<string>, b: Set<string>) => [...a].find((t) => b.has(t));
  const take = (p: MatchProposal) => {
    p.statementIds.forEach((x) => usedS.add(x));
    p.glIds.forEach((x) => usedG.add(x));
    out.push(p);
  };

  for (const rule of rules) {
    const w = rule.dateWindowDays;
    const base = { kind: rule.kind, ruleId: rule.id, confirmed: rule.autoConfirm };
    if (rule.kind === 'REFERENCE') {
      for (const s of S) {
        if (usedS.has(s.id)) continue;
        const ts = tokS.get(s.id)!;
        const cands = G.filter((g) => !usedG.has(g.id) && g.amount.eq(s.amount) && within(s.date, g.date, w) && shares(ts, tokG.get(g.id)!));
        if (cands.length !== 1) continue;
        const g = cands[0];
        const back = S.filter((x) => !usedS.has(x.id) && x.amount.eq(g.amount) && within(x.date, g.date, w) && shares(tokS.get(x.id)!, tokG.get(g.id)!));
        if (back.length !== 1) continue;
        take({ ...base, statementIds: [s.id], glIds: [g.id], key: shares(ts, tokG.get(g.id)!) });
      }
    } else if (rule.kind === 'GROUP') {
      for (const s of S) {
        if (usedS.has(s.id)) continue;
        for (const t of tokS.get(s.id)!) {
          const grp = G.filter((g) => !usedG.has(g.id) && tokG.get(g.id)!.has(t) && within(s.date, g.date, w) && g.amount.isNeg() === s.amount.isNeg());
          if (grp.length >= 2 && sum(grp).eq(s.amount)) {
            take({ ...base, statementIds: [s.id], glIds: grp.map((g) => g.id), key: t });
            break;
          }
        }
      }
      for (const g of G) {
        if (usedG.has(g.id)) continue;
        for (const t of tokG.get(g.id)!) {
          const grp = S.filter((s) => !usedS.has(s.id) && tokS.get(s.id)!.has(t) && within(s.date, g.date, w) && s.amount.isNeg() === g.amount.isNeg());
          if (grp.length >= 2 && sum(grp).eq(g.amount)) {
            take({ ...base, statementIds: grp.map((s) => s.id), glIds: [g.id], key: t });
            break;
          }
        }
      }
    } else {
      for (const s of S) {
        if (usedS.has(s.id)) continue;
        const cands = G.filter((g) => !usedG.has(g.id) && g.amount.eq(s.amount) && within(s.date, g.date, w));
        if (cands.length !== 1) continue;
        const g = cands[0];
        const back = S.filter((x) => !usedS.has(x.id) && x.amount.eq(g.amount) && within(x.date, g.date, w));
        if (back.length !== 1) continue;
        take({ ...base, statementIds: [s.id], glIds: [g.id] });
      }
    }
  }
  return out;
}

/**
 * The reconciliation statement at a date. statementBalance is the bank's closing balance; glBalance the ledger.
 * Uncleared GL items (deposits in transit, unpresented payments) and unrecorded statement items (charges, interest,
 * unidentified receipts) explain the difference; anything left is unexplained and blocks approval.
 */
export function reconciliationFigures(x: { statementBalance: Decimal; glBalance: Decimal; unclearedGl: Decimal[]; unrecordedStatement: Decimal[] }) {
  const depositsInTransit = x.unclearedGl.filter((a) => a.gt(0)).reduce((a, b) => a.plus(b), d(0));
  const unpresentedPayments = x.unclearedGl.filter((a) => a.lt(0)).reduce((a, b) => a.plus(b), d(0)).negated();
  const unrecordedCredits = x.unrecordedStatement.filter((a) => a.gt(0)).reduce((a, b) => a.plus(b), d(0));
  const unrecordedDebits = x.unrecordedStatement.filter((a) => a.lt(0)).reduce((a, b) => a.plus(b), d(0)).negated();
  const adjustedBank = x.statementBalance.plus(depositsInTransit).minus(unpresentedPayments);
  const adjustedBook = x.glBalance.plus(unrecordedCredits).minus(unrecordedDebits);
  return { depositsInTransit, unpresentedPayments, unrecordedCredits, unrecordedDebits, adjustedBank, adjustedBook, difference: adjustedBank.minus(adjustedBook) };
}
