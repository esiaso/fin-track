/**
 * Finance intelligence (Increment 28): the vocabulary of findings, their workflow, the contract with the Python engine
 * and the checks an engine result must pass before FinTrack stores it. Pure functions, shared by the API and the web app.
 */
import Decimal from 'decimal.js';
import { z } from 'zod';
import { Permission } from './permissions';

export const FINDING_DOMAINS = ['LEDGER', 'AP', 'AR', 'CASH', 'PAYROLL', 'DOCTORS', 'BUDGET'] as const;
export type FindingDomain = (typeof FINDING_DOMAINS)[number];
/** Seeing a finding needs the read permission of the records behind it, on top of intelligence:read. */
export const DOMAIN_PERMISSION: Record<FindingDomain, Permission> = {
  LEDGER: Permission.LEDGER_READ,
  AP: Permission.AP_READ,
  AR: Permission.AR_READ,
  CASH: Permission.CASH_READ,
  PAYROLL: Permission.PAYROLL_READ,
  DOCTORS: Permission.DOCTORS_READ,
  BUDGET: Permission.BUDGET_READ,
};
export const DOMAIN_LABEL: Record<FindingDomain, string> = { LEDGER: 'General ledger', AP: 'Payables', AR: 'Receivables', CASH: 'Cash and bank', PAYROLL: 'Payroll', DOCTORS: "Doctors' fees", BUDGET: 'Budgets' };

export const FINDING_CATEGORY_LABEL: Record<string, string> = {
  DUPLICATE_TRANSACTION: 'Duplicate transaction',
  UNUSUAL_SUPPLIER_PAYMENT: 'Unusual supplier payment',
  UNUSUAL_CASH_MOVEMENT: 'Unusual cash movement',
  UNUSUAL_FREQUENCY: 'Unusual frequency',
  SUSPICIOUS_ADJUSTMENT: 'Adjustment to check',
  OUTSIDE_PATTERN: 'Outside the usual pattern',
  EXPENDITURE_TREND: 'Expenditure trend',
  BUDGET_COMPLIANCE: 'Budget compliance',
  LIQUIDITY: 'Liquidity',
  RECEIVABLE_DELAY: 'Delayed receivable',
  COLLECTION_TREND: 'Collection trend',
};

export const FINDING_RISKS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type FindingRisk = (typeof FINDING_RISKS)[number];
export const FINDING_OUTCOMES = ['CONFIRMED', 'EXPLAINED', 'FALSE_ALARM'] as const;
export type FindingOutcome = (typeof FINDING_OUTCOMES)[number];
export const OUTCOME_LABEL: Record<FindingOutcome, string> = { CONFIRMED: 'Confirmed: something was wrong', EXPLAINED: 'Explained: unusual but correct', FALSE_ALARM: 'False alarm' };

export type FindingStatus = 'OPEN' | 'ASSIGNED' | 'INVESTIGATING' | 'AWAITING_REVIEW' | 'CLOSED';
export type FindingAction = 'ASSIGN' | 'START' | 'CONCLUDE' | 'ACCEPT' | 'RETURN';
const TRANSITIONS: Record<FindingAction, { from: FindingStatus[]; to: FindingStatus }> = {
  ASSIGN: { from: ['OPEN', 'ASSIGNED', 'INVESTIGATING'], to: 'ASSIGNED' },
  START: { from: ['ASSIGNED'], to: 'INVESTIGATING' },
  CONCLUDE: { from: ['INVESTIGATING'], to: 'AWAITING_REVIEW' },
  ACCEPT: { from: ['AWAITING_REVIEW'], to: 'CLOSED' },
  RETURN: { from: ['AWAITING_REVIEW'], to: 'INVESTIGATING' },
};
/** High and critical findings need a second person to accept the conclusion; lower ones close with the officer's own. */
export const needsReview = (risk: string) => risk === 'HIGH' || risk === 'CRITICAL';
/** The status an action leads to, or null when it is not allowed now. */
export function nextFindingStatus(status: FindingStatus, action: FindingAction, risk: string): FindingStatus | null {
  const t = TRANSITIONS[action];
  if (!t.from.includes(status)) return null;
  return action === 'CONCLUDE' && !needsReview(risk) ? 'CLOSED' : t.to;
}

// ───────────── the engine's answers ─────────────

const Money = z.string().regex(/^-?\d{1,20}\.\d{4}$/);
const Id = z.string().min(1).max(200);
export const EngineEvidence = z.object({ label: z.string().max(200), kind: z.enum(['MONEY', 'PERCENT', 'COUNT', 'DAYS', 'TIMES', 'TEXT']), value: z.string().max(300) });
export type EngineEvidence = z.infer<typeof EngineEvidence>;
export const EngineFinding = z.object({
  rule: z.string().regex(/^[A-Z_]{3,60}$/),
  category: z.string().refine((c) => c in FINDING_CATEGORY_LABEL, 'unknown category'),
  domain: z.enum(FINDING_DOMAINS),
  title: z.string().min(3).max(200),
  period: z.string().regex(/^\d{4}-\d{2}$/),
  /** What makes this finding the same one when a later run sees it again. */
  key: z.string().min(1).max(20_000),
  refs: z.array(z.object({ id: Id, role: z.enum(['SUSPECT', 'COMPARISON']) })),
  subject: Id.nullable(),
  party: Id.nullable(),
  account: Id.nullable(),
  facility: Id.nullable(),
  department: Id.nullable(),
  exposure: Money,
  risk: z.enum(FINDING_RISKS),
  confidence: z.number().min(0).max(1),
  evidence: z.array(EngineEvidence).min(1).max(40),
  explanation: z.string().min(10).max(4000),
  recommendation: z.string().min(10).max(2000),
});
export type EngineFinding = z.infer<typeof EngineFinding>;
export const EngineAnomalies = z.object({ engine_version: z.string(), findings: z.array(EngineFinding), tested: z.record(z.number().int()), notes: z.array(z.string()) });
export type EngineAnomalies = z.infer<typeof EngineAnomalies>;
export const EngineBudgetRow = z.object({
  id: Id, appropriation: Money, actual: Money, forecast: Money, low: Money, high: Money,
  method: z.enum(['MONTHLY_AVERAGE', 'RECENT_WEIGHTED', 'ELAPSED_TIME', 'NONE']), months_used: z.number().int(),
  status: z.enum(['OVER', 'LIKELY_OVER', 'ON_TRACK', 'UNDERUSED', 'NO_BUDGET', 'TOO_EARLY']), confidence: z.number(),
});
export type EngineBudgetRow = z.infer<typeof EngineBudgetRow>;
export const EngineBudget = z.object({ engine_version: z.string(), rows: z.array(EngineBudgetRow), findings: z.array(EngineFinding), notes: z.array(z.string()) });
export type EngineBudget = z.infer<typeof EngineBudget>;
export const EngineCashWeek = z.object({
  week: z.number().int(), start: z.string().date(), end: z.string().date(), known_in: Money, known_out: Money, expected_in: Money, expected_out: Money,
  closing_known: Money, closing_expected: Money, closing_cautious: Money.nullable(),
});
export type EngineCashWeek = z.infer<typeof EngineCashWeek>;
export const EngineCashFlow = z.object({
  engine_version: z.string(),
  forecast: z.object({
    history_weeks: z.number().int(), trend_used: z.boolean(), method_in: z.string().nullable(), method_out: z.string().nullable(),
    error_in: z.number().nullable(), error_out: z.number().nullable(), weeks: z.array(EngineCashWeek).min(1),
  }),
  findings: z.array(EngineFinding),
  notes: z.array(z.string()),
});
export type EngineCashFlow = z.infer<typeof EngineCashFlow>;
export const EngineExplanation = z.object({ source: z.enum(['TEMPLATE', 'LLM']), model: z.string().nullable(), explanation: z.string().min(1).max(4000), reason: z.string().nullable() });
export type EngineExplanation = z.infer<typeof EngineExplanation>;

// ───────────── checks before anything is stored ─────────────

const sum = (xs: Decimal[]) => xs.reduce((a, b) => a.plus(b), new Decimal(0));

/**
 * Why a finding cannot be trusted, or null. Every record it names must be one FinTrack sent, and the exposure cannot be
 * more than the records (or the subject's own figure) behind it.
 */
export function findingProblem(f: EngineFinding, amounts: ReadonlyMap<string, string>, subjectLimit: ReadonlyMap<string, string>): string | null {
  const unknown = f.refs.find((r) => !amounts.has(r.id));
  if (unknown) return `names a record that was not sent (${unknown.id})`;
  if (new Set(f.refs.map((r) => r.id)).size !== f.refs.length) return 'names a record twice';
  const suspects = f.refs.filter((r) => r.role === 'SUSPECT');
  const exposure = new Decimal(f.exposure);
  if (exposure.lte(0)) return 'has no exposure';
  if (suspects.length) {
    if (exposure.gt(sum(suspects.map((r) => new Decimal(amounts.get(r.id)!))))) return 'claims more exposure than its records hold';
    return null;
  }
  if (!f.subject || !subjectLimit.has(f.subject)) return 'names neither a record nor a known subject';
  return exposure.gt(new Decimal(subjectLimit.get(f.subject)!)) ? 'claims more exposure than its subject allows' : null;
}

/** The forecast must start from the ledger's cash, repeat the booked items it was given, and add up week by week. */
export function cashForecastProblem(weeks: EngineCashWeek[], opening: string, known: { inflow: string; outflow: string }[]): string | null {
  if (weeks.length !== known.length) return 'has a different number of weeks';
  let booked = new Decimal(opening);
  let expected = new Decimal(opening);
  for (const [i, w] of weeks.entries()) {
    if (!new Decimal(w.known_in).eq(known[i].inflow) || !new Decimal(w.known_out).eq(known[i].outflow)) return `changed the booked items of week ${w.week}`;
    booked = booked.plus(w.known_in).minus(w.known_out);
    expected = expected.plus(w.expected_in).minus(w.expected_out);
    if (!booked.eq(w.closing_known) || !expected.eq(w.closing_expected)) return `does not add up in week ${w.week}`;
  }
  return null;
}

/** Budget and actual come back exactly as sent, and nothing is forecast below what is already spent. */
export function budgetForecastProblem(rows: EngineBudgetRow[], sent: { id: string; appropriation: string; actual: string }[]): string | null {
  if (rows.length !== sent.length) return 'has a different number of vote heads';
  const byId = new Map(sent.map((s) => [s.id, s]));
  for (const r of rows) {
    const s = byId.get(r.id);
    if (!s) return 'names an unknown vote head';
    if (!new Decimal(r.appropriation).eq(s.appropriation) || !new Decimal(r.actual).eq(s.actual)) return 'changed a budget or an actual';
    if (new Decimal(r.forecast).lt(r.actual) || new Decimal(r.low).gt(r.forecast) || new Decimal(r.high).lt(r.forecast)) return 'has a forecast outside its own range';
  }
  return null;
}

/** Puts the real references and names back into a text the engine wrote with tokens. */
export function fillTokens(text: string, tokens: Record<string, string | null | undefined>): string {
  return text.replace(/\{([A-Z0-9]+)\}/g, (_, k: string) => tokens[k] ?? 'the record');
}

/** Upper case, no punctuation, no leading zeros in number groups: how two spellings of one document number compare. */
export function numberKey(ref: string): string {
  return ref.toUpperCase().replace(/[^A-Z0-9]+/g, '').replace(/(^|[A-Z])0+(?=\d)/g, '$1');
}

// ───────────── how useful each rule has been ─────────────

export interface RuleQuality { rule: string; raised: number; closed: number; confirmed: number; explained: number; falseAlarms: number; usefulShare: string | null }
/** Share of closed findings that were worth raising (confirmed or explained), once ten have been closed. */
export function ruleQuality(rows: { rule: string; outcome: string | null; count: number }[]): RuleQuality[] {
  const by = new Map<string, RuleQuality>();
  for (const r of rows) {
    const q = by.get(r.rule) ?? { rule: r.rule, raised: 0, closed: 0, confirmed: 0, explained: 0, falseAlarms: 0, usefulShare: null };
    q.raised += r.count;
    if (r.outcome) q.closed += r.count;
    if (r.outcome === 'CONFIRMED') q.confirmed += r.count;
    if (r.outcome === 'EXPLAINED') q.explained += r.count;
    if (r.outcome === 'FALSE_ALARM') q.falseAlarms += r.count;
    by.set(r.rule, q);
  }
  return [...by.values()]
    .map((q) => ({ ...q, usefulShare: q.closed >= 10 ? new Decimal(q.closed - q.falseAlarms).div(q.closed).times(100).toFixed(0) : null }))
    .sort((a, b) => b.raised - a.raised);
}
