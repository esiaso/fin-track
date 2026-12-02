/**
 * Reconciliation and reporting governance (Increment 24): the balance sheet reconciliation register, supporting
 * documents, the compliance calendar (returns, instalment tax, licence renewals) and the cash flow statement.
 * Pure functions, shared by the API and its tests. The fiscal year runs January to December (A-GOV-01).
 */
import Decimal from 'decimal.js';

const D = (v: Decimal.Value) => new Decimal(v);
const pad = (n: number) => String(n).padStart(2, '0');
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
const ymd = (y: number, m: number, day: number) => `${y}-${pad(m)}-${pad(Math.min(day, lastDay(y, m)))}`;
/** Month arithmetic on (year, month 1-12). */
const addMonths = (y: number, m: number, n: number) => {
  const t = y * 12 + (m - 1) + n;
  return { y: Math.floor(t / 12), m: (t % 12) + 1 };
};

// ───────────── reconciliation register ─────────────

export const RECON_FREQUENCIES = ['MONTHLY', 'QUARTERLY', 'ANNUAL'] as const;
export type ReconFrequency = (typeof RECON_FREQUENCIES)[number];
export const RECON_FREQUENCY_LABEL: Record<ReconFrequency, string> = { MONTHLY: 'Every month', QUARTERLY: 'Each quarter end', ANNUAL: 'Year end' };

/** Whether an account reconciled at `frequency` is due for the period ending on `periodEnd` (YYYY-MM-DD). */
export function reconDue(frequency: ReconFrequency, periodEnd: string): boolean {
  const m = Number(periodEnd.slice(5, 7));
  if (frequency === 'MONTHLY') return true;
  if (frequency === 'QUARTERLY') return m % 3 === 0;
  return m === 12;
}

export type ReconState = 'NOT_STARTED' | 'DRAFT' | 'PREPARED' | 'REVIEWED' | 'STALE';
export const RECON_STATE_LABEL: Record<ReconState, string> = {
  NOT_STARTED: 'Not started', DRAFT: 'Being prepared', PREPARED: 'Waiting for review', REVIEWED: 'Reviewed', STALE: 'Ledger moved since review',
};

/**
 * Unexplained difference: ledger balance less the supporting balance less the explained items. Each explained item
 * is signed the way it moves the ledger away from the support (a deposit in transit is +, an unpresented cheque −).
 */
export function reconUnexplained(ledger: Decimal.Value, supporting: Decimal.Value, items: Decimal.Value[]): Decimal {
  return items.reduce<Decimal>((a, i) => a.minus(D(i)), D(ledger).minus(D(supporting)));
}

/** Items that explain a ledger balance against an approved bank reconciliation (all four figures held positive). */
export function bankReconItems(x: { depositsInTransit: Decimal.Value; unpresentedPayments: Decimal.Value; unrecordedCredits: Decimal.Value; unrecordedDebits: Decimal.Value }) {
  return [
    { description: 'Deposits in transit', amount: D(x.depositsInTransit) },
    { description: 'Unpresented payments', amount: D(x.unpresentedPayments).negated() },
    { description: 'Bank credits not yet in the books', amount: D(x.unrecordedCredits).negated() },
    { description: 'Bank charges and debits not yet in the books', amount: D(x.unrecordedDebits) },
  ].filter((i) => !i.amount.isZero());
}

// ───────────── supporting documents ─────────────

export const DOCUMENT_ENTITY_TYPES = ['JOURNAL', 'RECONCILIATION', 'COMPLIANCE_ITEM', 'LICENCE'] as const;
export type DocumentEntityType = (typeof DOCUMENT_ENTITY_TYPES)[number];
export const DOCUMENT_MAX_BYTES = 5 * 1024 * 1024;
export const DOCUMENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  csv: 'text/csv',
  txt: 'text/plain',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  eml: 'message/rfc822',
};

/** The stored content type for a file name, or null when the type is not accepted. */
export function documentContentType(fileName: string): string | null {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  return fileName.includes('.') ? DOCUMENT_TYPES[ext] ?? null : null;
}

/** File name made safe for storage keys and download headers (keeps letters, digits, dot, dash, underscore, space). */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.normalize('NFKD').replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, ' ').trim();
  return (clean || 'file').slice(0, 150);
}

/** Retain-until date: the upload date plus whole years (29 February rolls to 28 February). */
export function retainUntil(uploadedOn: string, years: number): string {
  const y = Number(uploadedOn.slice(0, 4)) + years;
  const m = Number(uploadedOn.slice(5, 7));
  return ymd(y, m, Number(uploadedOn.slice(8, 10)));
}

// ───────────── compliance calendar ─────────────

export const OBLIGATION_KINDS = ['STATUTORY_RETURN', 'TAX_PAYMENT', 'MANAGEMENT_REPORT'] as const;
export type ObligationKind = (typeof OBLIGATION_KINDS)[number];
export const OBLIGATION_KIND_LABEL: Record<ObligationKind, string> = { STATUTORY_RETURN: 'Statutory return', TAX_PAYMENT: 'Tax payment', MANAGEMENT_REPORT: 'Management report' };
export const OBLIGATION_FREQUENCIES = ['MONTHLY', 'QUARTERLY', 'ANNUAL', 'INSTALMENT_TAX'] as const;
export type ObligationFrequency = (typeof OBLIGATION_FREQUENCIES)[number];
export const OBLIGATION_FREQUENCY_LABEL: Record<ObligationFrequency, string> = { MONTHLY: 'Monthly', QUARTERLY: 'Quarterly', ANNUAL: 'Yearly', INSTALMENT_TAX: 'Instalment tax (4 × 25%)' };

/** Instalment tax: 25% each on the 20th of the 4th, 6th, 9th and 12th months of the fiscal year (decision 9). */
export const INSTALMENT_MONTHS = [4, 6, 9, 12] as const;
export const INSTALMENT_SHARE = '0.25';

export interface ObligationSpec {
  frequency: ObligationFrequency;
  /** Day of the month the return or payment is due (clamped to the month's last day). */
  dueDay: number;
  /** Months after the end of the period covered (PAYE for November is due in December: 1). Ignored for instalment tax. */
  dueMonthsAfter: number;
  /** Estimated tax for the year (instalment tax only); each instalment is 25% of it. */
  annualAmount?: string | null;
}

export interface DueOccurrence { periodLabel: string; periodStart: string; periodEnd: string; dueDate: string; instalment: number | null; amount: string | null }

/** Every occurrence of an obligation whose due date falls between `from` and `to` (inclusive, YYYY-MM-DD). */
export function obligationOccurrences(spec: ObligationSpec, from: string, to: string): DueOccurrence[] {
  const out: DueOccurrence[] = [];
  const y0 = Number(from.slice(0, 4)) - 2;
  const y1 = Number(to.slice(0, 4)) + 1;
  const push = (o: DueOccurrence) => {
    if (o.dueDate >= from && o.dueDate <= to) out.push(o);
  };
  for (let y = y0; y <= y1; y++) {
    if (spec.frequency === 'INSTALMENT_TAX') {
      INSTALMENT_MONTHS.forEach((m, i) =>
        push({ periodLabel: `${y} instalment ${i + 1} of 4`, periodStart: `${y}-01-01`, periodEnd: `${y}-12-31`, dueDate: ymd(y, m, spec.dueDay), instalment: i + 1, amount: spec.annualAmount ? D(spec.annualAmount).times(INSTALMENT_SHARE).toDecimalPlaces(2).toFixed(2) : null }),
      );
      continue;
    }
    const ends = spec.frequency === 'MONTHLY' ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : spec.frequency === 'QUARTERLY' ? [3, 6, 9, 12] : [12];
    for (const m of ends) {
      const span = spec.frequency === 'MONTHLY' ? 1 : spec.frequency === 'QUARTERLY' ? 3 : 12;
      const start = addMonths(y, m, -(span - 1));
      const due = addMonths(y, m, spec.dueMonthsAfter);
      const label = spec.frequency === 'MONTHLY' ? `${y}-${pad(m)}` : spec.frequency === 'QUARTERLY' ? `${y} Q${m / 3}` : `${y}`;
      push({ periodLabel: label, periodStart: ymd(start.y, start.m, 1), periodEnd: ymd(y, m, 31), dueDate: ymd(due.y, due.m, spec.dueDay), instalment: null, amount: null });
    }
  }
  return out.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.periodLabel.localeCompare(b.periodLabel)));
}

export type DueState = 'UPCOMING' | 'DUE_SOON' | 'OVERDUE' | 'SUBMITTED_ON_TIME' | 'SUBMITTED_LATE' | 'NOT_APPLICABLE';
export const DUE_STATE_LABEL: Record<DueState, string> = {
  UPCOMING: 'Upcoming', DUE_SOON: 'Due within 7 days', OVERDUE: 'Overdue', SUBMITTED_ON_TIME: 'Submitted on time', SUBMITTED_LATE: 'Submitted late', NOT_APPLICABLE: 'Not applicable',
};

export function dueState(x: { dueDate: string; submittedOn: string | null; notApplicable?: boolean }, today: string): DueState {
  if (x.notApplicable) return 'NOT_APPLICABLE';
  if (x.submittedOn) return x.submittedOn <= x.dueDate ? 'SUBMITTED_ON_TIME' : 'SUBMITTED_LATE';
  if (x.dueDate < today) return 'OVERDUE';
  const soon = new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86_400_000).toISOString().slice(0, 10);
  return x.dueDate <= soon ? 'DUE_SOON' : 'UPCOMING';
}

/**
 * KPI 5.3: reports and returns submitted by their due date as a share of those due. An item counts once its due date
 * has passed (or it was submitted); items marked not applicable are left out.
 */
export function onTimeRate(items: { dueDate: string; submittedOn: string | null; notApplicable?: boolean }[], today: string): { due: number; onTime: number; pct: string | null } {
  const counted = items.filter((i) => !i.notApplicable && (i.dueDate < today || i.submittedOn));
  const onTime = counted.filter((i) => i.submittedOn && i.submittedOn <= i.dueDate).length;
  return { due: counted.length, onTime, pct: counted.length ? D(onTime).div(counted.length).times(100).toDecimalPlaces(2).toFixed(2) : null };
}

// ───────────── licence and accreditation renewals ─────────────

export type LicenceState = 'VALID' | 'RENEWAL_DUE' | 'EXPIRED';
export const LICENCE_STATE_LABEL: Record<LicenceState, string> = { VALID: 'Valid', RENEWAL_DUE: 'Renewal due', EXPIRED: 'Expired' };

/** The reminder date (expiry less the reminder days) and the licence's state on `today`. */
export function licenceState(expiry: string, reminderDays: number, today: string): { state: LicenceState; remindOn: string; daysLeft: number } {
  const e = Date.parse(expiry + 'T00:00:00Z');
  const remindOn = new Date(e - reminderDays * 86_400_000).toISOString().slice(0, 10);
  const daysLeft = Math.round((e - Date.parse(today + 'T00:00:00Z')) / 86_400_000);
  return { state: expiry < today ? 'EXPIRED' : today >= remindOn ? 'RENEWAL_DUE' : 'VALID', remindOn, daysLeft };
}

// ───────────── cash flow statement (indirect method) ─────────────

export const CASH_FLOW_CLASSES = ['CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH'] as const;
export type CashFlowClass = (typeof CASH_FLOW_CLASSES)[number];
export const CASH_FLOW_CLASS_LABEL: Record<CashFlowClass, string> = {
  CASH: 'Cash and cash equivalents', OPERATING: 'Working capital (operating)', INVESTING: 'Investing', FINANCING: 'Financing', NON_CASH: 'Non-cash (added back)',
};

export interface CashFlowAccount {
  accountId: string;
  code: string;
  name: string;
  type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
  cls: CashFlowClass;
  /** Base-currency movement over the range, debit positive. */
  movement: Decimal.Value;
  /** Balance at the start of the range (cash accounts only matter). */
  opening: Decimal.Value;
  /** Base-only movement on cash accounts (revaluation at closing rates), debit positive. */
  fxMovement?: Decimal.Value;
}

export interface CashFlowLine { accountId: string | null; code: string; name: string; amount: string }
export interface CashFlowResult {
  surplus: string;
  operating: { adjustments: CashFlowLine[]; workingCapital: CashFlowLine[]; total: string };
  investing: { lines: CashFlowLine[]; total: string };
  financing: { lines: CashFlowLine[]; total: string };
  netChange: string;
  fxEffect: string;
  openingCash: string;
  closingCash: string;
  /** Opening cash + net change + exchange effect − closing cash: always zero when the ledger balances. */
  difference: string;
}

/**
 * Indirect method from ledger movements. The surplus is revenue less expenses; every balance sheet account other than
 * cash then adds the opposite of its movement (an asset going up uses cash, a liability going up provides it), in the
 * section its class names. Exchange differences booked on cash accounts are taken out of operating and shown on their own.
 */
export function buildCashFlow(accounts: CashFlowAccount[]): CashFlowResult {
  const f = (v: Decimal) => v.toFixed(4);
  const line = (a: CashFlowAccount, v: Decimal): CashFlowLine => ({ accountId: a.accountId, code: a.code, name: a.name, amount: f(v) });
  const pl = accounts.filter((a) => a.type === 'REVENUE' || a.type === 'EXPENSE');
  const bs = accounts.filter((a) => !(a.type === 'REVENUE' || a.type === 'EXPENSE'));
  const surplus = pl.reduce((s, a) => s.minus(D(a.movement)), D(0));
  const cash = bs.filter((a) => a.cls === 'CASH');
  const fx = cash.reduce((s, a) => s.plus(D(a.fxMovement ?? 0)), D(0));
  const flows = (cls: CashFlowClass) => bs.filter((a) => a.cls === cls && !D(a.movement).isZero()).map((a) => line(a, D(a.movement).negated()));
  const adjustments = flows('NON_CASH');
  if (!fx.isZero()) adjustments.push({ accountId: null, code: '', name: 'Exchange differences on cash balances', amount: f(fx.negated()) });
  const workingCapital = flows('OPERATING');
  const investing = flows('INVESTING');
  const financing = flows('FINANCING');
  const tot = (ls: CashFlowLine[]) => ls.reduce((s, l) => s.plus(D(l.amount)), D(0));
  const operatingTotal = surplus.plus(tot(adjustments)).plus(tot(workingCapital));
  const netChange = operatingTotal.plus(tot(investing)).plus(tot(financing));
  const openingCash = cash.reduce((s, a) => s.plus(D(a.opening)), D(0));
  const closingCash = cash.reduce((s, a) => s.plus(D(a.opening)).plus(D(a.movement)), D(0));
  return {
    surplus: f(surplus),
    operating: { adjustments, workingCapital, total: f(operatingTotal) },
    investing: { lines: investing, total: f(tot(investing)) },
    financing: { lines: financing, total: f(tot(financing)) },
    netChange: f(netChange),
    fxEffect: f(fx),
    openingCash: f(openingCash),
    closingCash: f(closingCash),
    difference: f(openingCash.plus(netChange).plus(fx).minus(closingCash)),
  };
}

/**
 * Default class for an account with none set: bank and petty cash accounts are cash; asset register cost accounts are
 * investing; accumulated depreciation is non-cash; equity is financing; everything else is working capital.
 */
export function defaultCashFlowClass(x: { type: string; controlType: string; isCashAccount: boolean; isAssetCost: boolean; isAccumulatedDepreciation: boolean }): CashFlowClass {
  if (x.controlType === 'BANK' || x.isCashAccount) return 'CASH';
  if (x.isAccumulatedDepreciation) return 'NON_CASH';
  if (x.isAssetCost) return 'INVESTING';
  if (x.type === 'EQUITY') return 'FINANCING';
  return 'OPERATING';
}
