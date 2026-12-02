/**
 * Financial Operations Framework (Increment 21): the 24 KPIs the framework assigns to finance owners across eight
 * areas, with their formulas, default targets, owner roles and where their data comes from.
 *
 * This register is separate from the collection and claims scorecards in kpi.ts: those score individual staff
 * against weighted targets; this one monitors each framework KPI against its own target, with one named owner.
 * Default targets are the framework's; like every target they only colour a result after a second person approves.
 */
import Decimal from 'decimal.js';
import { Permission } from './permissions';
import type { Role } from './permissions';

export const FOP_FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY'] as const;
export type FopFrequency = (typeof FOP_FREQUENCIES)[number];
export type FopUnit = 'PCT' | 'HOURS' | 'DAYS' | 'BUSINESS_DAYS' | 'WORKING_DAYS';
export type FopDirection = 'HIGHER' | 'LOWER';
export type FopRag = 'GREEN' | 'AMBER' | 'RED' | 'NO_TARGET' | 'NO_DATA';

export interface FopSource {
  /** COMPUTED: FinTrack measures it today. AWAITING: the data does not exist yet. */
  status: 'COMPUTED' | 'AWAITING';
  /** Where the data comes from, or will come from. */
  system: 'FINTRACK' | 'CLINITRACK' | 'PEOPLETRACK' | 'SUPPLYTRACK';
  /** Increment that brings the data (for AWAITING). */
  increment?: number;
  note: string;
}

export interface FopKpiDefinition {
  code: string;
  /** Framework reference, e.g. "3.2". */
  ref: string;
  area: number;
  name: string;
  unit: FopUnit;
  direction: FopDirection;
  formula: string;
  numerator: string;
  denominator: string;
  exclusions: string;
  /** First is the framework's reporting frequency; others are also measured. */
  frequencies: FopFrequency[];
  defaultTarget: string;
  /** How far past the target (in the KPI's unit) a result is amber rather than red. */
  defaultAmber: string;
  ownerTitle: string;
  ownerRole: Role;
  /** Needed (besides fop:read) to see the records behind a result, unless you are the KPI's owner. */
  detailPermission: Permission;
  /** Measured per facility as well as for the whole company. */
  facilityScoped: boolean;
  source: FopSource;
}

export const FOP_AREAS: { area: number; name: string }[] = [
  { area: 1, name: 'Patient billing & invoicing' },
  { area: 2, name: 'Claims management & submission' },
  { area: 3, name: 'Credit control & debt management' },
  { area: 4, name: 'Treasury & cash management' },
  { area: 5, name: 'Financial accounting & reporting' },
  { area: 6, name: 'Tariff setting & management' },
  { area: 7, name: 'Payroll & staff costs' },
  { area: 8, name: 'Procurement & supply chain' },
];

const P = Permission;
const fin = (note: string): FopSource => ({ status: 'COMPUTED', system: 'FINTRACK', note });
const awaiting = (system: FopSource['system'], increment: number, note: string): FopSource => ({ status: 'AWAITING', system, increment, note });

export const FOP_CATALOGUE: FopKpiDefinition[] = [
  // 1. Patient billing & invoicing
  { code: 'BILL_COMPLETENESS', ref: '1.1', area: 1, name: 'Billing completeness', unit: 'PCT', direction: 'HIGHER',
    formula: '(Total billed services / Total clinical rendered services) × 100', numerator: 'Services billed on the day', denominator: 'Services rendered (clinically signed off) on the day',
    exclusions: 'None stated', frequencies: ['DAILY', 'MONTHLY'], defaultTarget: '99.5', defaultAmber: '0.5', ownerTitle: 'Billing Manager', ownerRole: 'KPI_OWNER',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('CliniTrack\'s daily rendered-versus-billed summary per department (Increment 26).') },
  { code: 'BILL_ERROR_RATE', ref: '1.2', area: 1, name: 'Billing error rate', unit: 'PCT', direction: 'LOWER',
    formula: '(Bills with revisions or credit notes / Total issued invoices) × 100', numerator: 'Invoices first issued in the period that were later revised (a newer CliniTrack version) or credited', denominator: 'Invoices first issued in the period (by the first version\'s invoice date)',
    exclusions: 'None', frequencies: ['WEEKLY', 'MONTHLY'], defaultTarget: '1.0', defaultAmber: '0.5', ownerTitle: 'Senior Billing Officer', ownerRole: 'KPI_OWNER',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('CliniTrack invoice versions and credit notes already held by FinTrack.') },
  { code: 'BILL_SERVICE_TO_INVOICE', ref: '1.3', area: 1, name: 'Time from service to invoice', unit: 'HOURS', direction: 'LOWER',
    formula: 'Average hours from clinical sign-off to final invoice issue', numerator: 'Hours from clinical sign-off to invoice finalisation, summed', denominator: 'Invoices finalised in the period',
    exclusions: 'Invoices without a clinical sign-off time; later versions of an invoice', frequencies: ['MONTHLY'], defaultTarget: '2', defaultAmber: '1', ownerTitle: 'Patient Billing Lead', ownerRole: 'KPI_OWNER',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Clinical sign-off and finalisation times on CliniTrack\'s invoice event (Increment 26). Invoices sent without a sign-off time are left out.') },

  // 2. Claims management & submission
  { code: 'CLAIM_TURNAROUND', ref: '2.1', area: 2, name: 'Claims submission turnaround', unit: 'HOURS', direction: 'LOWER',
    formula: 'Average hours from patient discharge to clean claim dispatch', numerator: 'Hours from discharge to dispatch, summed', denominator: 'Claims dispatched in the period',
    exclusions: 'Claims without a discharge or dispatch time; resubmissions (the first dispatch counts)', frequencies: ['DAILY', 'MONTHLY'], defaultTarget: '24', defaultAmber: '12', ownerTitle: 'Claims Manager', ownerRole: 'CLAIMS_MANAGER',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Discharge and clean-claim dispatch times on CliniTrack\'s claim event (Increment 26). Claims sent without both times are left out.') },
  { code: 'CLAIM_FIRST_PASS', ref: '2.2', area: 2, name: 'First-pass acceptance rate', unit: 'PCT', direction: 'HIGHER',
    formula: '(Claims accepted on first submission / Total claims submitted) × 100', numerator: 'Claims adjudicated in the period that were fully approved without a payer query or a resubmission', denominator: 'Claims adjudicated in the period',
    exclusions: 'Claims not yet adjudicated (still with the payer)', frequencies: ['WEEKLY', 'MONTHLY'], defaultTarget: '95', defaultAmber: '5', ownerTitle: 'Claims Audit Lead', ownerRole: 'CLAIMS_AUDIT_LEAD',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Claim statuses, queries and resubmissions from CliniTrack and payer status files.') },
  { code: 'CLAIM_REJECTION_RATE', ref: '2.3', area: 2, name: 'Claims rejection rate (by value)', unit: 'PCT', direction: 'LOWER',
    formula: '(Rejected claims value / Total submitted claims value) × 100', numerator: 'Value rejected on claims adjudicated in the period', denominator: 'Value claimed on those claims',
    exclusions: 'Claims not yet adjudicated', frequencies: ['MONTHLY'], defaultTarget: '3.0', defaultAmber: '2', ownerTitle: 'Credit Control & Claims Lead', ownerRole: 'CREDIT_CLAIMS_LEAD',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Claim adjudications already held by FinTrack.') },

  // 3. Credit control & debt management
  { code: 'CREDIT_DSO', ref: '3.1', area: 3, name: 'Days sales outstanding (debtor days)', unit: 'DAYS', direction: 'LOWER',
    formula: '(Total accounts receivable / Total credit gross revenue) × 365', numerator: 'Open receivables (payer and patient shares) at the period end', denominator: 'Amount billed to receivables in the 365 days to the period end',
    exclusions: 'None. Foreign-currency items are left out of this shilling measure.', frequencies: ['MONTHLY'], defaultTarget: '45', defaultAmber: '10', ownerTitle: 'Credit Control Manager', ownerRole: 'CREDIT_CONTROL_MANAGER',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Receivables sub-ledger.') },
  { code: 'CREDIT_OVER_90', ref: '3.2', area: 3, name: 'Debt over 90 days', unit: 'PCT', direction: 'LOWER',
    formula: '(AR over 90 days outstanding / Total accounts receivable) × 100', numerator: 'Open balance at the period end on items invoiced more than 90 days before it', denominator: 'Open balance at the period end',
    exclusions: 'None (disputed items and claims still with the payer are included)', frequencies: ['MONTHLY'], defaultTarget: '5.0', defaultAmber: '5', ownerTitle: 'Senior Credit Officer', ownerRole: 'SENIOR_CREDIT_OFFICER',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Receivables sub-ledger.') },
  { code: 'CREDIT_COLLECTION_EFFICIENCY', ref: '3.3', area: 3, name: 'Debt collection efficiency', unit: 'PCT', direction: 'HIGHER',
    formula: '(Cash collected from AR / Total maturing AR billed) × 100', numerator: 'Cash allocated in the period to the items in the denominator, net of reversals', denominator: 'Items due by the period end: overdue balance at its start plus items falling due in it, less credit notes, write-offs and transfers in the period',
    exclusions: 'Items not yet due at the period end', frequencies: ['MONTHLY'], defaultTarget: '92', defaultAmber: '7', ownerTitle: 'Debt Collections Lead', ownerRole: 'DEBT_COLLECTIONS_LEAD',
    detailPermission: P.AR_READ, facilityScoped: true, source: fin('Receivables sub-ledger and remittance allocations.') },

  // 4. Treasury & cash management
  { code: 'TREASURY_FORECAST_ACCURACY', ref: '4.1', area: 4, name: 'Cash-flow forecast accuracy', unit: 'PCT', direction: 'HIGHER',
    formula: '100 − (|Actual cash − Forecast cash| / Actual cash × 100)', numerator: 'Difference between the frozen forecast and actual cash', denominator: 'Actual cash',
    exclusions: 'None stated', frequencies: ['MONTHLY'], defaultTarget: '95', defaultAmber: '5', ownerTitle: 'Treasury Manager', ownerRole: 'TREASURY_MANAGER',
    detailPermission: P.CASH_READ, facilityScoped: false, source: fin('Weekly frozen 13-week forecasts against closing book cash in the bank accounts (base currency).') },
  { code: 'TREASURY_RECON_ON_TIME', ref: '4.2', area: 4, name: 'Bank reconciliations on time', unit: 'PCT', direction: 'HIGHER',
    formula: '(Reconciliations completed within 2 days of the cut-off / Total accounts) × 100', numerator: 'Active bank, M-PESA, cash and card accounts with an approved reconciliation to the cut-off, approved within 2 business days after it', denominator: 'Active accounts that existed at the cut-off',
    exclusions: 'Inactive accounts', frequencies: ['WEEKLY', 'MONTHLY'], defaultTarget: '100', defaultAmber: '10', ownerTitle: 'Treasury Accountant', ownerRole: 'TREASURY_ACCOUNTANT',
    detailPermission: P.CASH_READ, facilityScoped: true, source: fin('Bank reconciliations. Weekly cut-off is each Friday; monthly is the month end.') },
  { code: 'TREASURY_PAYMENTS_ON_TIME', ref: '4.3', area: 4, name: 'Payments made within timelines', unit: 'PCT', direction: 'HIGHER',
    formula: '(Disbursements paid on schedule / Total approved payments) × 100', numerator: 'Supplier payments paid in the period on or before the invoice due date', denominator: 'Supplier payments paid in the period',
    exclusions: 'Failed and cancelled payments', frequencies: ['MONTHLY'], defaultTarget: '98', defaultAmber: '3', ownerTitle: 'Treasury Officer', ownerRole: 'TREASURY_OFFICER',
    detailPermission: P.AP_READ, facilityScoped: true, source: fin('Supplier payment runs against invoice due dates.') },

  // 5. Financial accounting & reporting
  { code: 'GL_CLOSE_DAYS', ref: '5.1', area: 5, name: 'Month-end close completion time', unit: 'BUSINESS_DAYS', direction: 'LOWER',
    formula: 'Business days from month end to final GL close and sign-off', numerator: 'Business days (Monday to Friday) after the period end until it was closed (soft-closed or locked) for the last time', denominator: '—',
    exclusions: 'None. An open period shows the business days elapsed so far.', frequencies: ['MONTHLY'], defaultTarget: '4', defaultAmber: '2', ownerTitle: 'Financial Controller', ownerRole: 'FINANCE_CONTROLLER',
    detailPermission: P.LEDGER_READ, facilityScoped: false, source: fin('Fiscal period close history.') },
  { code: 'GL_RECONCILIATIONS_REVIEWED', ref: '5.2', area: 5, name: 'Account reconciliations reviewed', unit: 'PCT', direction: 'HIGHER',
    formula: '(Fully reconciled balance sheet accounts / Total GL accounts) × 100', numerator: 'Balance sheet accounts reconciled and reviewed for the period', denominator: 'Balance sheet accounts in the reconciliation register',
    exclusions: 'None stated', frequencies: ['MONTHLY'], defaultTarget: '100', defaultAmber: '5', ownerTitle: 'Senior General Accountant', ownerRole: 'SENIOR_GENERAL_ACCOUNTANT',
    detailPermission: P.LEDGER_READ, facilityScoped: false, source: fin('Balance sheet reconciliation register: accounts due in the period whose reconciliation is reviewed and still matches the ledger.') },
  { code: 'GL_REPORTS_ON_TIME', ref: '5.3', area: 5, name: 'Financial reports issued on deadline', unit: 'PCT', direction: 'HIGHER',
    formula: '(Reports submitted on schedule / Total required compliance reports) × 100', numerator: 'Reports and returns submitted by their due date', denominator: 'Reports and returns due in the period',
    exclusions: 'None stated', frequencies: ['MONTHLY'], defaultTarget: '100', defaultAmber: '5', ownerTitle: 'Financial Reporting Lead', ownerRole: 'FINANCIAL_REPORTING_LEAD',
    detailPermission: P.COMPLIANCE_READ, facilityScoped: false, source: fin('Compliance calendar: returns, tax payments and management reports due in the period, submitted by their due date.') },

  // 6. Tariff setting & management
  { code: 'TARIFF_COVERAGE', ref: '6.1', area: 6, name: 'Services with approved tariffs', unit: 'PCT', direction: 'HIGHER',
    formula: '(Active services with master tariff / Total active chargemaster items) × 100', numerator: 'Active services with an approved tariff', denominator: 'Active chargemaster items',
    exclusions: 'None stated', frequencies: ['QUARTERLY'], defaultTarget: '100', defaultAmber: '2', ownerTitle: 'Tariff & Costing Manager', ownerRole: 'TARIFF_COSTING_MANAGER',
    detailPermission: P.TARIFF_READ, facilityScoped: false, source: fin('Chargemaster services active at the period end with an approved price (payer or cash) in force on that day.') },
  { code: 'TARIFF_REVIEWS_DONE', ref: '6.2', area: 6, name: 'Scheduled tariff reviews completed', unit: 'PCT', direction: 'HIGHER',
    formula: '(Departmental tariff reviews conducted / Total scheduled reviews) × 100', numerator: 'Reviews completed', denominator: 'Reviews scheduled in the period',
    exclusions: 'None stated', frequencies: ['HALF_YEARLY'], defaultTarget: '95', defaultAmber: '5', ownerTitle: 'Financial Analyst', ownerRole: 'FINANCIAL_ANALYST',
    detailPermission: P.TARIFF_READ, facilityScoped: false, source: fin('Departmental tariff reviews due in the period that were completed by the period end.') },
  { code: 'TARIFF_BILLING_ERRORS', ref: '6.3', area: 6, name: 'Tariff-related billing errors', unit: 'PCT', direction: 'LOWER',
    formula: '(Billing rejections due to price mismatches / Total issued invoices) × 100', numerator: 'Invoices issued in the period with a billed price that differs from the approved tariff, or a claim line the payer rejected for a price mismatch', denominator: 'Invoices issued in the period',
    exclusions: 'None stated', frequencies: ['MONTHLY'], defaultTarget: '0.1', defaultAmber: '0.1', ownerTitle: 'Tariff Compliance Officer', ownerRole: 'TARIFF_COMPLIANCE_OFFICER',
    detailPermission: P.TARIFF_READ, facilityScoped: true, source: fin('Billed price exceptions (Increment 25) and payer rejections that CliniTrack categorises as a price mismatch (Increment 26).') },

  // 7. Payroll & staff costs
  { code: 'PAYROLL_ACCURACY', ref: '7.1', area: 7, name: 'Payroll accuracy rate', unit: 'PCT', direction: 'HIGHER',
    formula: '100 − (Discrepancy value / Total monthly gross payroll × 100)', numerator: 'Discrepancy value: corrections in adjustment batches for the payroll month (their correction value, else their gross), plus the gross change made by corrected versions of its batches, plus corrections PeopleTrack reports were made before approval', denominator: 'Gross of the month\'s regular payroll batches (latest versions)',
    exclusions: 'Corrections made before approval count only when PeopleTrack sends their value', frequencies: ['MONTHLY'], defaultTarget: '99.8', defaultAmber: '0.2', ownerTitle: 'Payroll Manager', ownerRole: 'PAYROLL_MANAGER',
    detailPermission: P.PAYROLL_READ, facilityScoped: true, source: fin('PeopleTrack payroll batches, their corrected versions, adjustment batches and correction values (Increment 26).') },
  { code: 'PAYROLL_ON_TIME', ref: '7.2', area: 7, name: 'Payroll paid on time', unit: 'PCT', direction: 'HIGHER',
    formula: '(Monthly payroll paid on or before salary date / Scheduled payroll runs) × 100', numerator: 'Regular payroll batches whose payable employees were all paid by pay runs dated on or before the salary date', denominator: 'Regular payroll batches whose salary date fell in the period and has passed',
    exclusions: 'Lines not payable or reversed', frequencies: ['MONTHLY'], defaultTarget: '100', defaultAmber: '5', ownerTitle: 'Senior Payroll Officer', ownerRole: 'SENIOR_PAYROLL_OFFICER',
    detailPermission: P.PAYROLL_READ, facilityScoped: true, source: fin('PeopleTrack salary dates (the batch pay date when no salary date is sent) and FinTrack salary pay runs.') },
  { code: 'PAYROLL_COST_SHARE', ref: '7.3', area: 7, name: 'Payroll costs as % of revenue', unit: 'PCT', direction: 'LOWER',
    formula: '((Gross staff costs + Doctor payouts) / Total gross hospital revenue) × 100', numerator: 'Expense posted from PeopleTrack payroll, plus doctors\' professional fees expense', denominator: 'Revenue posted in the period (credits less debits on revenue accounts)',
    exclusions: 'None', frequencies: ['MONTHLY'], defaultTarget: '45', defaultAmber: '5', ownerTitle: 'HR & Finance Lead', ownerRole: 'HR_FINANCE_LEAD',
    detailPermission: P.LEDGER_READ, facilityScoped: true, source: fin('General ledger.') },

  // 8. Procurement & supply chain
  { code: 'PROC_CYCLE_TIME', ref: '8.1', area: 8, name: 'Procurement cycle time', unit: 'WORKING_DAYS', direction: 'LOWER',
    formula: 'Average working days from approved requisition to LPO issuance', numerator: 'Working days (Monday to Friday) from the requisition date to the PO date, summed', denominator: 'Purchase orders issued in the period against a requisition',
    exclusions: 'POs with no requisition. Measured from the requisition date until SupplyTrack sends the approval date.', frequencies: ['MONTHLY'], defaultTarget: '3', defaultAmber: '2', ownerTitle: 'Procurement Manager', ownerRole: 'PROCUREMENT_MANAGER',
    detailPermission: P.BUDGET_READ, facilityScoped: true, source: fin('SupplyTrack requisitions and purchase orders already held by FinTrack.') },
  { code: 'PROC_SPEND_IN_BUDGET', ref: '8.2', area: 8, name: 'Spend within approved budget', unit: 'PCT', direction: 'HIGHER',
    formula: '[1 − (Variance over budget / Total approved procurement budget)] × 100', numerator: 'Over-budget amount: consumption (commitments, received-not-invoiced and actuals) above each vote head\'s current budget, summed', denominator: 'Current approved budget across vote heads',
    exclusions: 'Spend outside any vote head', frequencies: ['MONTHLY'], defaultTarget: '98', defaultAmber: '3', ownerTitle: 'Supply Chain Analyst', ownerRole: 'SUPPLY_CHAIN_ANALYST',
    detailPermission: P.BUDGET_READ, facilityScoped: false, source: fin('Approved budget for the fiscal year, measured when computed and frozen at the period end.') },
  { code: 'PROC_STOCK_OUT', ref: '8.3', area: 8, name: 'Inventory stock-out rate', unit: 'PCT', direction: 'LOWER',
    formula: '(Stock-out incidents for essential medical items / Total requested items) × 100', numerator: 'Stock-out incidents for essential items', denominator: 'Essential items requested',
    exclusions: 'None stated', frequencies: ['MONTHLY'], defaultTarget: '1.0', defaultAmber: '1', ownerTitle: 'Stores & Inventory Controller', ownerRole: 'STORES_INVENTORY_CONTROLLER',
    detailPermission: P.BUDGET_READ, facilityScoped: true, source: fin('SupplyTrack\'s monthly stock-out counts for essential items (Increment 26).') },
];

export const fopByCode = (code: string) => FOP_CATALOGUE.find((k) => k.code === code);
export const FOP_UNIT_LABEL: Record<FopUnit, string> = { PCT: '%', HOURS: 'hours', DAYS: 'days', BUSINESS_DAYS: 'business days', WORKING_DAYS: 'working days' };

// ───────────── periods ─────────────

export interface FopPeriod { frequency: FopFrequency; key: string; start: string; end: string }

const DAY = 86_400_000;
const isoAt = (t: number) => new Date(t).toISOString().slice(0, 10);
const ms = (iso: string) => Date.parse(iso + 'T00:00:00Z');
export const addDaysIso = (iso: string, n: number) => isoAt(ms(iso) + n * DAY);
const pad = (n: number) => String(n).padStart(2, '0');
const monthEnd = (y: number, m: number) => isoAt(Date.UTC(y, m, 0)); // m is 1-based

/** ISO week (Monday to Sunday) of a date: the ISO year and week number. */
function isoWeek(iso: string): { year: number; week: number; monday: string } {
  const t = ms(iso);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // 0 = Monday
  const monday = t - dow * DAY;
  const thursday = monday + 3 * DAY;
  const year = new Date(thursday).getUTCFullYear();
  const jan4 = Date.UTC(year, 0, 4);
  const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY;
  return { year, week: Math.round((monday - week1Monday) / (7 * DAY)) + 1, monday: isoAt(monday) };
}

/** The calendar period of a frequency that contains a date. */
export function fopPeriodOf(frequency: FopFrequency, iso: string): FopPeriod {
  const [y, m] = iso.split('-').map(Number);
  switch (frequency) {
    case 'DAILY':
      return { frequency, key: iso, start: iso, end: iso };
    case 'WEEKLY': {
      const w = isoWeek(iso);
      return { frequency, key: `${w.year}-W${pad(w.week)}`, start: w.monday, end: addDaysIso(w.monday, 6) };
    }
    case 'MONTHLY':
      return { frequency, key: `${y}-${pad(m)}`, start: `${y}-${pad(m)}-01`, end: monthEnd(y, m) };
    case 'QUARTERLY': {
      const q = Math.ceil(m / 3);
      return { frequency, key: `${y}-Q${q}`, start: `${y}-${pad(q * 3 - 2)}-01`, end: monthEnd(y, q * 3) };
    }
    case 'HALF_YEARLY': {
      const h = m <= 6 ? 1 : 2;
      return { frequency, key: `${y}-H${h}`, start: `${y}-${h === 1 ? '01' : '07'}-01`, end: monthEnd(y, h * 6) };
    }
  }
}

/** Parse a period key ("2026-11-30", "2026-W48", "2026-11", "2026-Q4", "2026-H2"); throws on a key that does not fit. */
export function fopPeriodFromKey(frequency: FopFrequency, key: string): FopPeriod {
  const bad = () => new Error(`${key} is not a ${frequency.toLowerCase().replace('_', '-')} period`);
  let probe: string;
  if (frequency === 'DAILY') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || Number.isNaN(ms(key))) throw bad();
    probe = key;
  } else if (frequency === 'WEEKLY') {
    const m = /^(\d{4})-W(\d{2})$/.exec(key);
    if (!m) throw bad();
    const jan4 = Date.UTC(Number(m[1]), 0, 4);
    probe = isoAt(jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY + (Number(m[2]) - 1) * 7 * DAY);
  } else if (frequency === 'MONTHLY') {
    const m = /^(\d{4})-(\d{2})$/.exec(key);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) throw bad();
    probe = `${key}-01`;
  } else if (frequency === 'QUARTERLY') {
    const m = /^(\d{4})-Q([1-4])$/.exec(key);
    if (!m) throw bad();
    probe = `${m[1]}-${pad(Number(m[2]) * 3)}-01`;
  } else {
    const m = /^(\d{4})-H([12])$/.exec(key);
    if (!m) throw bad();
    probe = `${m[1]}-${m[2] === '1' ? '01' : '07'}-01`;
  }
  const p = fopPeriodOf(frequency, probe);
  if (p.key !== key) throw bad();
  return p;
}

/** The period before `p`. */
export const fopPreviousPeriod = (p: FopPeriod): FopPeriod => fopPeriodOf(p.frequency, addDaysIso(p.start, -1));

/** The `n` most recent periods ending with `last`, oldest first. */
export function fopPeriodsBack(last: FopPeriod, n: number): FopPeriod[] {
  const out = [last];
  while (out.length < n) out.unshift(fopPreviousPeriod(out[0]));
  return out;
}

/** Days after a period ends before its result is frozen, so late postings (close, reconciliations) are counted. */
export const FOP_FREEZE_AFTER_DAYS: Record<FopFrequency, number> = { DAILY: 1, WEEKLY: 3, MONTHLY: 10, QUARTERLY: 10, HALF_YEARLY: 10 };

/** Business days (Monday to Friday) strictly after `from` up to and including `to`; 0 when `to` <= `from`. */
export function businessDaysAfter(from: string, to: string): number {
  let n = 0;
  for (let t = ms(from) + DAY; t <= ms(to); t += DAY) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

/** The date `n` business days after `from`. */
export function addBusinessDays(from: string, n: number): string {
  let t = ms(from);
  let left = n;
  while (left > 0) {
    t += DAY;
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) left--;
  }
  return isoAt(t);
}

// ───────────── red / amber / green ─────────────

/**
 * GREEN when the result meets the target; AMBER when it misses by no more than `amber` (in the KPI's unit); RED
 * beyond that. No approved target gives NO_TARGET; no result gives NO_DATA.
 */
export function fopRag(value: string | null, target: string | null, amber: string | null, direction: FopDirection): FopRag {
  if (value === null) return 'NO_DATA';
  if (target === null) return 'NO_TARGET';
  const v = new Decimal(value);
  const t = new Decimal(target);
  const miss = direction === 'HIGHER' ? t.minus(v) : v.minus(t);
  if (miss.lte(0)) return 'GREEN';
  return miss.lte(new Decimal(amber ?? 0)) ? 'AMBER' : 'RED';
}
