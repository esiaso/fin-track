/**
 * Treasury and cash (Increment 23): the maintained rules table, forecast accuracy, runway, cashier balancing and the
 * weekly payment-priority list. Pure functions, shared by the API and its tests.
 */
import Decimal from 'decimal.js';
import { z } from 'zod';

// ───────────── rules table ─────────────

export type RuleUnit = 'AMOUNT' | 'COUNT';
/** COMPANY: one value for the company. FACILITY: a company value that a facility may override. */
export type RuleScope = 'COMPANY' | 'FACILITY';
export interface PolicyRuleDef { key: string; name: string; help: string; unit: RuleUnit; scope: RuleScope; default: string; min: string; max: string }

export const POLICY_RULES: PolicyRuleDef[] = [
  { key: 'RELEASE_DUAL_ABOVE', name: 'Two signatories above', help: 'Payment runs (suppliers and salaries) above this amount in base currency need two people to release them; at or below it, one.', unit: 'AMOUNT', scope: 'COMPANY', default: '1000000', min: '0', max: '1000000000000' },
  { key: 'PETTY_FLOAT_MAX', name: 'Largest petty cash float', help: 'No petty cash float (imprest) may be set above this amount.', unit: 'AMOUNT', scope: 'FACILITY', default: '50000', min: '0', max: '100000000' },
  { key: 'PETTY_VOUCHER_MAX', name: 'Largest petty cash voucher', help: 'No single petty cash voucher may be above this amount.', unit: 'AMOUNT', scope: 'FACILITY', default: '10000', min: '0', max: '100000000' },
  { key: 'PETTY_VOUCHER_APPROVAL_ABOVE', name: 'Petty cash vouchers needing approval', help: 'Vouchers above this amount wait for another person to approve them; at or below it the custodian’s entry is enough.', unit: 'AMOUNT', scope: 'FACILITY', default: '2000', min: '0', max: '100000000' },
  { key: 'CASHIER_VARIANCE_TOLERANCE', name: 'Cashier variance tolerance', help: 'Drawer and till differences up to this amount are shown but not listed as shortages or overages.', unit: 'AMOUNT', scope: 'FACILITY', default: '0', min: '0', max: '1000000' },
  { key: 'JOURNAL_ATTACHMENT_ABOVE', name: 'Manual journals needing a supporting document', help: 'Manual journals whose total is above this amount in base currency cannot be validated or approved without at least one attached document. Journals from other systems and sub-ledgers are exempt.', unit: 'AMOUNT', scope: 'COMPANY', default: '100000', min: '0', max: '1000000000000' },
  { key: 'DOCUMENT_RETENTION_YEARS', name: 'Years to keep supporting documents', help: 'Stored documents cannot be removed from the store until this many years after upload.', unit: 'COUNT', scope: 'COMPANY', default: '7', min: '5', max: '30' },
  { key: 'TARIFF_COMMITTEE_APPROVALS', name: 'Tariff Committee approvals per price change', help: 'How many different committee members must approve a price change before it is published. The person who proposed it never counts.', unit: 'COUNT', scope: 'COMPANY', default: '2', min: '2', max: '9' },
  { key: 'TARIFF_PRICE_TOLERANCE', name: 'Billed price tolerance', help: 'A billed unit price that differs from the approved tariff by no more than this amount is not listed as an exception.', unit: 'AMOUNT', scope: 'COMPANY', default: '0', min: '0', max: '100000' },
  { key: 'BILLING_UNBILLED_NOTE_DAYS', name: 'Unbilled services needing a root-cause note', help: 'A service still unbilled this many days after it was rendered needs a root-cause note on the unbilled services report.', unit: 'COUNT', scope: 'COMPANY', default: '2', min: '0', max: '90' },
  { key: 'CLAIM_TIME_BAR_WARN_DAYS', name: 'Claims time bar warning', help: 'Unclaimed payer invoices this many days or fewer from the payer\'s submission deadline are listed on the time bar worklist.', unit: 'COUNT', scope: 'COMPANY', default: '7', min: '1', max: '90' },
  { key: 'INTELLIGENCE_MATERIALITY', name: 'Smallest finding worth raising', help: 'Finance intelligence only raises findings whose exposure is at least this amount in base currency, and rates risk as a multiple of it.', unit: 'AMOUNT', scope: 'COMPANY', default: '10000', min: '1', max: '1000000000' },
  { key: 'MINIMUM_CASH_BALANCE', name: 'Minimum cash balance', help: 'Finance intelligence warns when bank balances in base currency are forecast to fall below this amount.', unit: 'AMOUNT', scope: 'COMPANY', default: '0', min: '0', max: '1000000000000' },
  { key: 'PLAN_MAX_INSTALMENTS', name: 'Longest payment plan', help: 'The most instalments a debtor payment plan may have.', unit: 'COUNT', scope: 'COMPANY', default: '36', min: '1', max: '36' },
];
export const POLICY_RULE = Object.fromEntries(POLICY_RULES.map((r) => [r.key, r])) as Record<string, PolicyRuleDef>;

export interface RuleVersion { key: string; facilityId: string | null; value: string; effectiveFrom: string }
export interface ResolvedRule { key: string; value: string; source: 'FACILITY' | 'COMPANY' | 'DEFAULT'; effectiveFrom: string | null }

/** The value in force on `date`: the latest approved facility version, else the latest company version, else the default. */
export function resolveRule(versions: RuleVersion[], key: string, facilityId: string | null, date: string): ResolvedRule {
  const def = POLICY_RULE[key];
  if (!def) throw new Error(`Unknown rule ${key}`);
  const latest = (fac: string | null) =>
    versions.filter((v) => v.key === key && v.facilityId === fac && v.effectiveFrom <= date).sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0];
  const f = facilityId && def.scope === 'FACILITY' ? latest(facilityId) : undefined;
  if (f) return { key, value: f.value, source: 'FACILITY', effectiveFrom: f.effectiveFrom };
  const c = latest(null);
  if (c) return { key, value: c.value, source: 'COMPANY', effectiveFrom: c.effectiveFrom };
  return { key, value: def.default, source: 'DEFAULT', effectiveFrom: null };
}

/** Problems with a proposed value, or null. */
export function ruleValueProblem(key: string, value: string, facilityId: string | null): string | null {
  const def = POLICY_RULE[key];
  if (!def) return `Unknown rule ${key}`;
  if (facilityId && def.scope === 'COMPANY') return `${def.name} is set for the whole company, not per facility`;
  if (def.unit === 'COUNT' ? !/^\d+$/.test(value) : !/^\d+(\.\d{1,2})?$/.test(value)) return `${def.name} must be ${def.unit === 'COUNT' ? 'a whole number' : 'an amount'}`;
  const v = new Decimal(value);
  if (v.lt(def.min) || v.gt(def.max)) return `${def.name} must be between ${def.min} and ${def.max}`;
  return null;
}

// ───────────── forecast accuracy (KPI 4.1) ─────────────

export interface AccuracyWeek { forecast: Decimal; actual: Decimal }

/**
 * Framework formula: 100 − |actual cash − forecast cash| / actual cash × 100, floored at 0. "Cash" is the closing book
 * balance of the bank accounts at the end of the week a snapshot forecast for its first week. Over several weeks
 * (a month) the differences and the actual balances are added up before dividing, so a big week counts for more.
 */
export function forecastAccuracy(weeks: AccuracyWeek[]): { accuracy: string | null; absError: string; actual: string } {
  const err = weeks.reduce((s, w) => s.plus(w.actual.minus(w.forecast).abs()), new Decimal(0));
  const act = weeks.reduce((s, w) => s.plus(w.actual.abs()), new Decimal(0));
  if (!weeks.length || act.isZero()) return { accuracy: null, absError: err.toFixed(4), actual: act.toFixed(4) };
  const pct = Decimal.max(0, new Decimal(100).minus(err.div(act).times(100)));
  return { accuracy: pct.toDecimalPlaces(2).toFixed(2), absError: err.toFixed(4), actual: act.toFixed(4) };
}

// ───────────── liquidity ─────────────

/** Days the cash lasts at the average daily committed outflow over the horizon; null when nothing is committed. */
export function runwayDays(cash: Decimal, committedOut: Decimal, horizonDays: number): number | null {
  if (committedOut.lte(0)) return null;
  if (cash.lte(0)) return 0;
  return Math.floor(cash.div(committedOut.div(horizonDays)).toNumber());
}

// ───────────── cashier sessions ─────────────

export const TENDERS = ['CASH', 'MPESA', 'CARD'] as const;
export type Tender = (typeof TENDERS)[number];

/** clinitrack.cashier_session.closed: a cashier's session at the till, with what the system expected and what was counted. */
export const CashierSessionClosedPayload = z.object({
  company_code: z.string().min(1),
  session_id: z.string().min(1).max(80),
  cashier_ref: z.string().min(1).max(80),
  cashier_name: z.string().max(120).optional(),
  till_ref: z.string().max(40).optional(),
  business_date: z.string().date(),
  opened_at: z.string().datetime({ offset: true }),
  closed_at: z.string().datetime({ offset: true }),
  currency: z.string().length(3),
  totals: z
    .array(z.object({ tender: z.enum(TENDERS), expected: z.string().regex(/^\d+(\.\d{1,4})?$/), counted: z.string().regex(/^\d+(\.\d{1,4})?$/), receipts: z.number().int().min(0).optional() }))
    .min(1)
    .refine((t) => new Set(t.map((x) => x.tender)).size === t.length, 'one line per tender'),
});
export type CashierSessionClosedPayload = z.infer<typeof CashierSessionClosedPayload>;
export const CASHIER_SESSION_EVENT = 'clinitrack.cashier_session.closed';

export type VarianceKind = 'SHORT' | 'OVER' | 'OK';
/** counted − reference: below −tolerance is a shortage, above +tolerance an overage. */
export function varianceKind(difference: Decimal, tolerance: Decimal): VarianceKind {
  if (difference.lt(tolerance.neg())) return 'SHORT';
  if (difference.gt(tolerance)) return 'OVER';
  return 'OK';
}

// ───────────── disbursement planning ─────────────

export const PRIORITY_ORDER = ['STATUTORY', 'PAYROLL_NET', 'DOCTORS', 'AP_SUPPLIERS'] as const;
export type PriorityCategory = (typeof PRIORITY_ORDER)[number];
export const PRIORITY_LABEL: Record<PriorityCategory, string> = { STATUTORY: 'Statutory', PAYROLL_NET: 'Salaries', DOCTORS: "Doctors' fees", AP_SUPPLIERS: 'Suppliers' };
export interface DuePayment { category: PriorityCategory; ref: string; payee: string; dueDate: string; amount: string }
export interface PlannedPayment extends DuePayment { rank: number; cumulative: string; fits: boolean }

/**
 * Orders the payments due by priority (statutory, salaries, doctors, suppliers), then oldest due date, then smallest
 * amount, and marks which fit in the cash available. Once one does not fit, nothing after it is marked as fitting,
 * so the list never skips ahead of a higher-priority payment.
 */
export function prioritisePayments(due: DuePayment[], available: Decimal): PlannedPayment[] {
  const sorted = [...due].sort(
    (a, b) => PRIORITY_ORDER.indexOf(a.category) - PRIORITY_ORDER.indexOf(b.category) || (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0) || new Decimal(a.amount).cmp(b.amount) || (a.ref < b.ref ? -1 : 1),
  );
  let cum = new Decimal(0);
  let open = true;
  return sorted.map((p, i) => {
    cum = cum.plus(p.amount);
    if (cum.gt(available)) open = false;
    return { ...p, rank: i + 1, cumulative: cum.toFixed(4), fits: open };
  });
}
