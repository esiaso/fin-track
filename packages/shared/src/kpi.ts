/**
 * KPI catalogue, default (proposed) targets and the scoring rules for collection and claims team scorecards.
 * Targets and weights here are proposals only: a target set must be approved per role, facility and period before a
 * scorecard can be published (see docs/assumptions.md, A-KPI-*).
 */
import Decimal from 'decimal.js';

export const KPI_ROLES = ['DEBT_MANAGER', 'DEBT_OFFICER', 'CLAIMS_MANAGER', 'CLAIMS_OFFICER'] as const;
export type KpiRole = (typeof KPI_ROLES)[number];
export type KpiUnit = 'PCT' | 'DAYS' | 'RATE' | 'AMOUNT';
export type KpiDirection = 'HIGHER' | 'LOWER';

export interface KpiDefinition {
  code: string;
  role: KpiRole;
  name: string;
  unit: KpiUnit;
  direction: KpiDirection;
  /** COMPUTED from ledger and sub-ledger data; MANUAL is entered by the reviewer (e.g. a quality sample). */
  source: 'COMPUTED' | 'MANUAL';
  numerator: string;
  denominator: string;
  exclusions: string;
  attribution: string;
  /** When the clock starts and stops, for SLA measures. */
  slaClock?: string;
  defaultTarget: string;
  defaultWeight: number;
}

/** Tunable parameters, overridable per target set. Days are calendar days unless stated. */
export interface KpiParams {
  claimSubmissionSlaDays: number;
  followUpGraceDays: number;
  disputeSlaDays: number;
  remittanceReconDays: number;
  rejectionResolutionDays: number;
  agedDays: number;
  scoreCap: number;
}
export const DEFAULT_KPI_PARAMS: KpiParams = {
  claimSubmissionSlaDays: 7,
  followUpGraceDays: 2,
  disputeSlaDays: 30,
  remittanceReconDays: 5,
  rejectionResolutionDays: 30,
  agedDays: 90,
  scoreCap: 120,
};

const PAYER_PENDING = 'Items whose claim is still with the payer (submitted, acknowledged, queried or resubmitted and not yet adjudicated) are excluded: payer delay is not held against staff.';

export const KPI_CATALOGUE: KpiDefinition[] = [
  // Debt manager (team, company or facility)
  { code: 'DM_CEI', role: 'DEBT_MANAGER', name: 'Collection efficiency (CEI)', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Cash collected in the period (allocations by receipt date, net of reversals)', denominator: 'Opening receivables + billed in period − credit notes, write-offs and transfers in period − closing current (not yet due) receivables',
    exclusions: `Credit notes, transfers and approved write-offs are not collections. ${PAYER_PENDING}`, attribution: 'Team (all debtors in scope)', defaultTarget: '85', defaultWeight: 20 },
  { code: 'DM_OVERDUE_REDUCTION', role: 'DEBT_MANAGER', name: 'Overdue reduction', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Overdue at period start − overdue at period end', denominator: 'Overdue at period start',
    exclusions: `Disputed items. ${PAYER_PENDING}`, attribution: 'Team', defaultTarget: '10', defaultWeight: 15 },
  { code: 'DM_DSO', role: 'DEBT_MANAGER', name: 'Days sales outstanding', unit: 'DAYS', direction: 'LOWER', source: 'COMPUTED',
    numerator: 'Closing receivables × days in period', denominator: 'Billed in period',
    exclusions: 'None (a whole-book measure)', attribution: 'Team', defaultTarget: '60', defaultWeight: 15 },
  { code: 'DM_AGED_SHARE', role: 'DEBT_MANAGER', name: 'Debt over 90 days', unit: 'PCT', direction: 'LOWER', source: 'COMPUTED',
    numerator: 'Open balance more than 90 days past due at period end', denominator: 'Open balance at period end',
    exclusions: `Disputed items. ${PAYER_PENDING}`, attribution: 'Team', defaultTarget: '25', defaultWeight: 15 },
  { code: 'DM_RECON', role: 'DEBT_MANAGER', name: 'Receipts reconciled on time', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Receipts fully allocated within 5 days of receipt', denominator: 'Receipts received in the period',
    exclusions: 'Receipts refunded in full', attribution: 'Team', slaClock: 'Starts on the receipt date; stops at the allocation that clears the receipt', defaultTarget: '95', defaultWeight: 10 },
  { code: 'DM_PRODUCTIVITY', role: 'DEBT_MANAGER', name: 'Team productivity', unit: 'RATE', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Collection activities logged by debt officers', denominator: 'Debt officers × working days (Mon–Fri)',
    exclusions: 'Activities by people who are not debt officers', attribution: 'Team', defaultTarget: '15', defaultWeight: 10 },
  { code: 'DM_PTP', role: 'DEBT_MANAGER', name: 'Promise-to-pay fulfilment', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Promises due in the period and kept', denominator: 'Promises due in the period',
    exclusions: 'Cancelled promises', attribution: 'Team', defaultTarget: '80', defaultWeight: 15 },
  // Debt officer (individual)
  { code: 'DO_COLLECTED', role: 'DEBT_OFFICER', name: 'Collections on assigned accounts', unit: 'AMOUNT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Cash allocated in the period to items of the payers (or patients) assigned to the officer', denominator: '—',
    exclusions: 'Allocations later reversed', attribution: 'Portfolio assignment in force on the allocation date', defaultTarget: '1000000', defaultWeight: 30 },
  { code: 'DO_FOLLOW_UP_SLA', role: 'DEBT_OFFICER', name: 'Follow-ups on time', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Next actions due in the period that were followed up by the due date (+2 days grace)', denominator: 'Next actions due in the period',
    exclusions: 'None (a follow-up by any colleague on the same debtor counts)', attribution: 'Officer who set the next action', slaClock: 'Starts at the activity; due at its next-action date', defaultTarget: '90', defaultWeight: 20 },
  { code: 'DO_PTP', role: 'DEBT_OFFICER', name: 'Commitments honoured', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Promises the officer recorded, due in the period, kept', denominator: 'Promises the officer recorded, due in the period',
    exclusions: 'Cancelled promises', attribution: 'Officer who recorded the promise', defaultTarget: '80', defaultWeight: 20 },
  { code: 'DO_DISPUTES', role: 'DEBT_OFFICER', name: 'Disputes resolved within SLA', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Disputes whose SLA ended in the period and were resolved within 30 days', denominator: 'Disputes whose SLA ended in the period',
    exclusions: 'None', attribution: 'Officer who opened the dispute', slaClock: 'Starts when the dispute is opened; stops at resolution', defaultTarget: '85', defaultWeight: 15 },
  { code: 'DO_DOCUMENTATION', role: 'DEBT_OFFICER', name: 'Documentation quality', unit: 'PCT', direction: 'HIGHER', source: 'MANUAL',
    numerator: 'Reviewer score from a sample of the officer\'s activities and promises', denominator: '100',
    exclusions: '—', attribution: 'Officer', defaultTarget: '90', defaultWeight: 15 },
  // Claims manager (team)
  { code: 'CM_SUBMISSION_SLA', role: 'CLAIMS_MANAGER', name: 'Claims submitted within SLA', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Claims first submitted within 7 days of the invoice date', denominator: 'Claims first submitted in the period',
    exclusions: 'None', attribution: 'Team', slaClock: 'Starts on the invoice date; stops at first submission', defaultTarget: '95', defaultWeight: 20 },
  { code: 'CM_FIRST_PASS', role: 'CLAIMS_MANAGER', name: 'First-pass acceptance', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Claims adjudicated in the period with no query or resubmission and not rejected', denominator: 'Claims adjudicated in the period',
    exclusions: 'Claims not yet adjudicated (with the payer)', attribution: 'Team', defaultTarget: '85', defaultWeight: 20 },
  { code: 'CM_REJECTION_RATE', role: 'CLAIMS_MANAGER', name: 'Rejection rate (by value)', unit: 'PCT', direction: 'LOWER', source: 'COMPUTED',
    numerator: 'Value rejected on claims adjudicated in the period', denominator: 'Value claimed on those claims',
    exclusions: 'Claims not yet adjudicated', attribution: 'Team', defaultTarget: '5', defaultWeight: 15 },
  { code: 'CM_BACKLOG', role: 'CLAIMS_MANAGER', name: 'Unclaimed backlog past SLA', unit: 'PCT', direction: 'LOWER', source: 'COMPUTED',
    numerator: 'Payer-share value invoiced more than 7 days before period end and not yet on a claim', denominator: 'Payer-share value invoiced and not yet on a claim at period end',
    exclusions: 'Payers that are not claimed (corporate, government, donor and staff accounts billed directly)', attribution: 'Team', defaultTarget: '5', defaultWeight: 15 },
  { code: 'CM_REMIT_RECON', role: 'CLAIMS_MANAGER', name: 'Payer remittances reconciled on time', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Payer remittances fully allocated within 5 days', denominator: 'Payer remittances received in the period',
    exclusions: 'Remittances refunded in full', attribution: 'Team', slaClock: 'Starts on the receipt date; stops at full allocation', defaultTarget: '95', defaultWeight: 10 },
  { code: 'CM_TEAM_QUALITY', role: 'CLAIMS_MANAGER', name: 'Team quality', unit: 'PCT', direction: 'HIGHER', source: 'MANUAL',
    numerator: 'Reviewer score from a quality sample of the team\'s claims', denominator: '100',
    exclusions: '—', attribution: 'Team', defaultTarget: '90', defaultWeight: 10 },
  { code: 'CM_REJECTION_RESOLUTION', role: 'CLAIMS_MANAGER', name: 'Rejections resolved within 30 days', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Claims rejected (fully or partly) whose 30 days ended in the period and were resubmitted, closed, moved to the patient or written off in time', denominator: 'Claims rejected whose 30 days ended in the period',
    exclusions: 'Time the resubmitted claim spends with the payer is not counted', attribution: 'Team', slaClock: 'Starts at adjudication; stops at resubmission, closure, transfer or write-off', defaultTarget: '80', defaultWeight: 10 },
  // Claims officer (individual)
  { code: 'CO_THROUGHPUT', role: 'CLAIMS_OFFICER', name: 'Claims per working day (complexity-weighted)', unit: 'RATE', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Claims first submitted, each weighted 1 + 0.25 per extra line (capped at 3)', denominator: 'Working days (Mon–Fri) in the period',
    exclusions: 'Resubmissions (counted under rework)', attribution: 'Submitting officer, else the officer assigned to the payer', defaultTarget: '20', defaultWeight: 25 },
  { code: 'CO_COMPLETENESS', role: 'CLAIMS_OFFICER', name: 'Completeness (not queried)', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Claims adjudicated in the period that were never queried by the payer', denominator: 'Claims adjudicated in the period',
    exclusions: 'Claims not yet adjudicated', attribution: 'Submitting officer', defaultTarget: '90', defaultWeight: 20 },
  { code: 'CO_ACCURACY', role: 'CLAIMS_OFFICER', name: 'Accuracy (value approved)', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Value approved on claims adjudicated in the period', denominator: 'Value claimed on those claims',
    exclusions: 'Claims not yet adjudicated', attribution: 'Submitting officer', defaultTarget: '95', defaultWeight: 20 },
  { code: 'CO_TIMELY', role: 'CLAIMS_OFFICER', name: 'Timely submission', unit: 'PCT', direction: 'HIGHER', source: 'COMPUTED',
    numerator: 'Claims first submitted within 7 days of the invoice date', denominator: 'Claims first submitted in the period',
    exclusions: 'None', attribution: 'Submitting officer', slaClock: 'Starts on the invoice date; stops at first submission', defaultTarget: '95', defaultWeight: 20 },
  { code: 'CO_REWORK', role: 'CLAIMS_OFFICER', name: 'Rework (resubmitted claims)', unit: 'PCT', direction: 'LOWER', source: 'COMPUTED',
    numerator: 'Claims first submitted in the period that were later resubmitted', denominator: 'Claims first submitted in the period',
    exclusions: 'None', attribution: 'Submitting officer', defaultTarget: '5', defaultWeight: 15 },
];

export const kpiByCode = (code: string) => KPI_CATALOGUE.find((k) => k.code === code);
export const kpisForRole = (role: KpiRole) => KPI_CATALOGUE.filter((k) => k.role === role);

/** Complexity weight of a claim for throughput: 1 for one line, +0.25 per extra line, at most 3. */
export const claimComplexity = (lines: number) => Math.min(3, 1 + 0.25 * Math.max(0, lines - 1));

/** Mon–Fri days between two ISO dates inclusive. Public holidays are not modelled. */
export function workingDays(from: string, to: string): number {
  let n = 0;
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86_400_000) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

/**
 * Score one KPI out of 100 (capped). HIGHER: actual / target. LOWER: target / actual (0 actual scores the cap).
 * A null actual (nothing to measure, e.g. no claims adjudicated) gives a null score and drops out of the total.
 */
export function scoreKpi(actual: string | null, target: string, direction: KpiDirection, cap = DEFAULT_KPI_PARAMS.scoreCap): string | null {
  if (actual === null) return null;
  const a = new Decimal(actual);
  const t = new Decimal(target);
  const c = new Decimal(cap);
  let s: Decimal;
  if (direction === 'HIGHER') s = t.lte(0) ? (a.gte(t) ? c : new Decimal(0)) : a.div(t).times(100);
  else s = a.lte(0) ? c : t.lte(0) ? new Decimal(0) : t.div(a).times(100);
  return Decimal.max(0, Decimal.min(c, s)).toDecimalPlaces(2).toFixed(2);
}

/** Weighted total of the scored lines; lines without a score are left out and the remaining weights re-based. */
export function weightedTotal(lines: { score: string | null; weight: number }[]): string | null {
  const scored = lines.filter((l) => l.score !== null && l.weight > 0);
  const w = scored.reduce((s, l) => s + l.weight, 0);
  if (!w) return null;
  return scored.reduce((s, l) => s.plus(new Decimal(l.score as string).times(l.weight)), new Decimal(0)).div(w).toDecimalPlaces(2).toFixed(2);
}

export type KpiRating = 'EXCEEDS' | 'MEETS' | 'PARTLY_MEETS' | 'BELOW';
export function ratingFor(total: string | null): KpiRating | null {
  if (total === null) return null;
  const t = Number(total);
  return t >= 100 ? 'EXCEEDS' : t >= 85 ? 'MEETS' : t >= 70 ? 'PARTLY_MEETS' : 'BELOW';
}

/** A ratio as a percentage to 2 dp, or null if the denominator is zero. */
export function pct(num: Decimal.Value, den: Decimal.Value): string | null {
  const dd = new Decimal(den);
  return dd.isZero() ? null : new Decimal(num).div(dd).times(100).toDecimalPlaces(2).toFixed(2);
}
