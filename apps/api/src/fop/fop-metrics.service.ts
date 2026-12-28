import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { addBusinessDays, addDaysIso, businessDaysAfter, d, Decimal, DEFAULT_KPI_PARAMS, dueState, FopPeriod, hoursBetween, positionFigures } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { KpiMetricsService } from '../kpis/kpi-metrics.service';
import { approvedBudgetFor, voteHeadFigures } from '../budgets/budgets-common';
import { SnapshotsService } from '../treasury/snapshots.service';
import { ReconService } from '../governance/recon.service';

/** One record behind a result, for the drill-down. `ok` says whether it counted in the KPI's favour. */
export interface FopRow { ref: string; label?: string; value?: string; ok?: boolean; note?: string }

export interface FopMeasure {
  /** COMPUTED: a value; NO_DATA: nothing to measure in the period (e.g. no claims adjudicated). */
  status: 'COMPUTED' | 'NO_DATA';
  numerator: string | null;
  denominator: string | null;
  value: string | null;
  note?: string;
  counts?: Record<string, string | number>;
  rows: FopRow[];
}

export interface FopScope { companyId: string; facilityId: string | null; period: FopPeriod; today: string }

const isoOf = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : null);
const dd = (x: Prisma.Decimal | string | number | null | undefined) => d(x == null ? 0 : x.toString());
const s4 = (x: Decimal) => x.toFixed(4);
const v2 = (x: Decimal) => x.toDecimalPlaces(2).toFixed(2);
const pctOf = (num: Decimal, den: Decimal) => v2(num.div(den).times(100));
const ROWS = 500;
/** The YYYY-MM months a period touches. */
const monthsIn = (start: string, end: string) => {
  const out: string[] = [];
  for (let y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7)); `${y}-${String(m).padStart(2, '0')}` <= end.slice(0, 7); m === 12 ? (y++, (m = 1)) : m++) out.push(`${y}-${String(m).padStart(2, '0')}`);
  return out;
};
const none = (note: string, counts?: FopMeasure['counts']): FopMeasure => ({ status: 'NO_DATA', numerator: null, denominator: null, value: null, note, counts, rows: [] });
/** Misses first, then the rest, capped. */
const order = (rows: FopRow[]) => [...rows].sort((a, b) => Number(a.ok ?? true) - Number(b.ok ?? true)).slice(0, ROWS);

/**
 * Computes the framework KPIs that FinTrack can measure from its own records (Increment 21). Each is measured for a
 * calendar period and, where it applies, one facility. See FOP_CATALOGUE for the definitions.
 */
@Injectable()
export class FopMetricsService {
  constructor(private readonly prisma: PrismaService, private readonly kpi: KpiMetricsService, private readonly snapshots: SnapshotsService, private readonly recon: ReconService) {}

  /** The codes this service can compute. */
  static readonly COMPUTED = [
    'BILL_ERROR_RATE', 'CLAIM_FIRST_PASS', 'CLAIM_REJECTION_RATE', 'CREDIT_DSO', 'CREDIT_OVER_90', 'CREDIT_COLLECTION_EFFICIENCY',
    'TREASURY_FORECAST_ACCURACY', 'TREASURY_RECON_ON_TIME', 'TREASURY_PAYMENTS_ON_TIME', 'GL_CLOSE_DAYS', 'GL_RECONCILIATIONS_REVIEWED', 'GL_REPORTS_ON_TIME', 'PAYROLL_ACCURACY', 'PAYROLL_ON_TIME', 'PAYROLL_COST_SHARE',
    'PROC_CYCLE_TIME', 'PROC_SPEND_IN_BUDGET', 'TARIFF_COVERAGE', 'TARIFF_REVIEWS_DONE', 'TARIFF_BILLING_ERRORS',
    'BILL_COMPLETENESS', 'BILL_SERVICE_TO_INVOICE', 'CLAIM_TURNAROUND', 'PROC_STOCK_OUT',
  ] as const;

  async measure(code: string, s: FopScope): Promise<FopMeasure> {
    switch (code) {
      case 'BILL_ERROR_RATE': return this.billingErrors(s);
      case 'CLAIM_FIRST_PASS': return this.firstPass(s);
      case 'CLAIM_REJECTION_RATE': return this.rejectionRate(s);
      case 'CREDIT_DSO': return this.dso(s);
      case 'CREDIT_OVER_90': return this.over90(s);
      case 'CREDIT_COLLECTION_EFFICIENCY': return this.collectionEfficiency(s);
      case 'TREASURY_FORECAST_ACCURACY': return this.forecastAccuracy(s);
      case 'TREASURY_RECON_ON_TIME': return this.reconOnTime(s);
      case 'TREASURY_PAYMENTS_ON_TIME': return this.paymentsOnTime(s);
      case 'GL_CLOSE_DAYS': return this.closeDays(s);
      case 'GL_RECONCILIATIONS_REVIEWED': return this.reconsReviewed(s);
      case 'GL_REPORTS_ON_TIME': return this.reportsOnTime(s);
      case 'PAYROLL_ACCURACY': return this.payrollAccuracy(s);
      case 'PAYROLL_ON_TIME': return this.payrollOnTime(s);
      case 'PAYROLL_COST_SHARE': return this.payrollCostShare(s);
      case 'PROC_CYCLE_TIME': return this.cycleTime(s);
      case 'PROC_SPEND_IN_BUDGET': return this.spendInBudget(s);
      case 'TARIFF_COVERAGE': return this.tariffCoverage(s);
      case 'TARIFF_REVIEWS_DONE': return this.tariffReviews(s);
      case 'TARIFF_BILLING_ERRORS': return this.tariffBillingErrors(s);
      case 'BILL_COMPLETENESS': return this.billCompleteness(s);
      case 'BILL_SERVICE_TO_INVOICE': return this.serviceToInvoice(s);
      case 'CLAIM_TURNAROUND': return this.claimTurnaround(s);
      case 'PROC_STOCK_OUT': return this.stockOutRate(s);
      default: throw new Error(`${code} is not computed by FinTrack yet`);
    }
  }

  private fac(s: FopScope, column: Prisma.Sql) {
    return s.facilityId ? Prisma.sql`AND ${column} = ${s.facilityId}::uuid` : Prisma.empty;
  }

  // ───────────── 1. billing ─────────────

  /** 1.2: invoices first issued in the period that were later revised (newer CliniTrack version) or credited. */
  private async billingErrors(s: FopScope): Promise<FopMeasure> {
    const rows = await this.prisma.$queryRaw<{ source_entity_id: string; invoice_number: string; invoice_date: Date; versions: number; credits: number }[]>`
      WITH first AS (
        SELECT DISTINCT ON (source_entity_id) source_entity_id, invoice_number, invoice_date, facility_id
          FROM ar_invoices WHERE company_id = ${s.companyId}::uuid
         ORDER BY source_entity_id, source_version ASC
      )
      SELECT f.source_entity_id, f.invoice_number, f.invoice_date,
             (SELECT COUNT(*)::int FROM ar_invoices v WHERE v.company_id = ${s.companyId}::uuid AND v.source_entity_id = f.source_entity_id) AS versions,
             (SELECT COUNT(*)::int FROM ar_credit_notes n JOIN ar_invoices v ON v.id = n.invoice_id WHERE v.company_id = ${s.companyId}::uuid AND v.source_entity_id = f.source_entity_id) AS credits
        FROM first f
       WHERE f.invoice_date BETWEEN ${s.period.start}::date AND ${s.period.end}::date ${this.fac(s, Prisma.sql`f.facility_id`)}`;
    if (!rows.length) return none('No invoices were first issued in the period');
    const bad = rows.filter((r) => r.versions > 1 || r.credits > 0);
    return {
      status: 'COMPUTED', numerator: String(bad.length), denominator: String(rows.length), value: pctOf(d(bad.length), d(rows.length)),
      counts: { invoices: rows.length, revised: rows.filter((r) => r.versions > 1).length, credited: rows.filter((r) => r.credits > 0).length },
      rows: order(rows.map((r) => ({ ref: r.invoice_number, ok: !(r.versions > 1 || r.credits > 0), note: [`issued ${isoOf(r.invoice_date)}`, r.versions > 1 ? `${r.versions} versions` : null, r.credits ? `${r.credits} credit note(s)` : null].filter(Boolean).join(', ') }))),
    };
  }

  /** 1.1: services billed over services rendered, from CliniTrack's daily summaries (per department) in the period. */
  private async billCompleteness(s: FopScope): Promise<FopMeasure> {
    const days = await this.prisma.billingDaySummary.findMany({ where: { companyId: s.companyId, businessDate: { gte: new Date(s.period.start), lte: new Date(s.period.end) }, ...(s.facilityId ? { facilityId: s.facilityId } : {}) } });
    const rendered = days.reduce((a, x) => a + x.renderedCount, 0);
    if (!rendered) return none('CliniTrack sent no rendered services for the period', { days: new Set(days.map((x) => isoOf(x.businessDate))).size });
    const billed = days.reduce((a, x) => a + x.billedCount, 0);
    const byDept = new Map<string, { r: number; b: number; gap: Decimal }>();
    for (const x of days) {
      const a = byDept.get(x.departmentCode) ?? { r: 0, b: 0, gap: d(0) };
      a.r += x.renderedCount; a.b += x.billedCount; a.gap = a.gap.plus(dd(x.renderedValue)).minus(dd(x.billedValue));
      byDept.set(x.departmentCode, a);
    }
    const target = d(99.5);
    const rows: FopRow[] = [...byDept.entries()].map(([code, a]) => {
      const pct = a.r ? d(a.b).div(a.r).times(100) : null;
      return { ref: code, value: pct ? v2(pct) : undefined, ok: pct ? pct.gte(target) : true, note: `${a.b} of ${a.r} services billed; value gap ${s4(a.gap)}` };
    }).sort((x, y) => Number(x.value ?? 100) - Number(y.value ?? 100));
    return {
      status: 'COMPUTED', numerator: String(billed), denominator: String(rendered), value: pctOf(d(billed), d(rendered)),
      counts: { days: new Set(days.map((x) => isoOf(x.businessDate))).size, departments: byDept.size, rendered, billed }, rows: order(rows),
    };
  }

  /** 1.3: hours from clinical sign-off to finalisation, invoices first finalised in the period with a sign-off time. */
  private async serviceToInvoice(s: FopScope): Promise<FopMeasure> {
    const start = new Date(`${s.period.start}T00:00:00+03:00`);
    const end = new Date(Date.parse(`${s.period.end}T00:00:00+03:00`) + 86_400_000);
    const inPeriod = await this.prisma.$queryRaw<{ invoice_number: string; signoff: Date | null; finalized: Date }[]>`
      WITH first AS (
        SELECT DISTINCT ON (source_entity_id) invoice_number, clinical_signoff_at, finalized_at
          FROM ar_invoices WHERE company_id = ${s.companyId}::uuid ${this.fac(s, Prisma.sql`facility_id`)}
         ORDER BY source_entity_id, source_version ASC
      )
      SELECT invoice_number, clinical_signoff_at AS signoff, finalized_at AS finalized FROM first WHERE finalized_at >= ${start} AND finalized_at < ${end}`;
    const timed = inPeriod.map((r) => ({ ...r, hours: hoursBetween(r.signoff, r.finalized) })).filter((r) => r.hours);
    if (!timed.length) return none('No invoice finalised in the period carried a clinical sign-off time', { finalised: inPeriod.length });
    const total = timed.reduce((a, r) => a.plus(r.hours!), d(0));
    const target = d(2);
    return {
      status: 'COMPUTED', numerator: v2(total), denominator: String(timed.length), value: v2(total.div(timed.length)),
      counts: { finalised: inPeriod.length, withSignOff: timed.length, withoutSignOff: inPeriod.length - timed.length },
      rows: order(timed.sort((a, b) => b.hours!.comparedTo(a.hours!)).map((r) => ({ ref: r.invoice_number, value: v2(r.hours!), ok: r.hours!.lte(target), note: `signed off ${r.signoff!.toISOString()}, finalised ${r.finalized!.toISOString()}` }))),
    };
  }

  // ───────────── 2. claims ─────────────

  /** 2.1: hours from discharge to the first clean-claim dispatch, claims dispatched in the period with both times. */
  private async claimTurnaround(s: FopScope): Promise<FopMeasure> {
    const start = new Date(`${s.period.start}T00:00:00+03:00`);
    const end = new Date(Date.parse(`${s.period.end}T00:00:00+03:00`) + 86_400_000);
    const claims = await this.prisma.claim.findMany({
      where: { companyId: s.companyId, dispatchedAt: { gte: start, lt: end }, ...(s.facilityId ? { invoice: { facilityId: s.facilityId } } : {}) },
      select: { claimNumber: true, dischargeAt: true, dispatchedAt: true, payer: { select: { code: true } } },
    });
    const timed = claims.map((c) => ({ ...c, hours: hoursBetween(c.dischargeAt, c.dispatchedAt) })).filter((c) => c.hours);
    if (!timed.length) return none('No claim dispatched in the period carried a discharge time', { dispatched: claims.length });
    const total = timed.reduce((a, c) => a.plus(c.hours!), d(0));
    const target = d(24);
    return {
      status: 'COMPUTED', numerator: v2(total), denominator: String(timed.length), value: v2(total.div(timed.length)),
      counts: { dispatched: claims.length, withDischarge: timed.length },
      rows: order(timed.sort((a, b) => b.hours!.comparedTo(a.hours!)).map((c) => ({ ref: c.claimNumber, label: c.payer.code, value: v2(c.hours!), ok: c.hours!.lte(target), note: `discharged ${c.dischargeAt!.toISOString()}, dispatched ${c.dispatchedAt!.toISOString()}` }))),
    };
  }

  private async adjudicated(s: FopScope) {
    return this.prisma.$queryRaw<{ claim_number: string; status: string; claimed: Prisma.Decimal; rejected: Prisma.Decimal; query_count: number; resubmit_count: number; adjudicated_at: Date; base: boolean }[]>`
      SELECT c.claim_number, c.status::text, c.claimed_amount AS claimed, c.rejected_amount AS rejected, c.query_count, c.resubmit_count, c.adjudicated_at,
             inv.currency = (SELECT base_currency FROM companies WHERE id = ${s.companyId}::uuid) AS base
        FROM ar_claims c JOIN ar_invoices inv ON inv.id = c.invoice_id
       WHERE c.company_id = ${s.companyId}::uuid AND c.adjudicated_at BETWEEN ${s.period.start}::date AND ${s.period.end}::date
         ${this.fac(s, Prisma.sql`inv.facility_id`)}`;
  }

  /** 2.2: fully approved with no payer query and no resubmission, of claims adjudicated in the period. */
  private async firstPass(s: FopScope): Promise<FopMeasure> {
    const claims = await this.adjudicated(s);
    if (!claims.length) return none('No claims were adjudicated in the period');
    const ok = (c: (typeof claims)[number]) => c.query_count === 0 && c.resubmit_count === 0 && dd(c.rejected).isZero() && c.status !== 'REJECTED';
    const n = claims.filter(ok).length;
    return {
      status: 'COMPUTED', numerator: String(n), denominator: String(claims.length), value: pctOf(d(n), d(claims.length)),
      counts: { adjudicated: claims.length, firstPass: n, queried: claims.filter((c) => c.query_count > 0).length, resubmitted: claims.filter((c) => c.resubmit_count > 0).length },
      rows: order(claims.map((c) => ({ ref: c.claim_number, ok: ok(c), value: s4(dd(c.rejected)), note: [c.status.toLowerCase().replace('_', ' '), c.query_count ? `${c.query_count} quer${c.query_count > 1 ? 'ies' : 'y'}` : null, c.resubmit_count ? `${c.resubmit_count} resubmission(s)` : null].filter(Boolean).join(', ') }))),
    };
  }

  /** 2.3: value rejected over value claimed, claims adjudicated in the period (shilling claims). */
  private async rejectionRate(s: FopScope): Promise<FopMeasure> {
    const claims = (await this.adjudicated(s)).filter((c) => c.base);
    const claimed = claims.reduce((a, c) => a.plus(dd(c.claimed)), d(0));
    if (claimed.isZero()) return none('No shilling claims were adjudicated in the period');
    const rejected = claims.reduce((a, c) => a.plus(dd(c.rejected)), d(0));
    return {
      status: 'COMPUTED', numerator: s4(rejected), denominator: s4(claimed), value: pctOf(rejected, claimed), counts: { adjudicated: claims.length },
      rows: claims.filter((c) => dd(c.rejected).gt(0)).sort((a, b) => dd(b.rejected).comparedTo(dd(a.rejected))).slice(0, ROWS).map((c) => ({ ref: c.claim_number, ok: false, value: s4(dd(c.rejected)), note: `claimed ${s4(dd(c.claimed))}` })),
    };
  }

  // ───────────── 3. credit control ─────────────

  private facts(s: FopScope, from: string) {
    return this.kpi.itemFacts({ companyId: s.companyId, facilityId: s.facilityId, from, to: s.period.end, subjectUserId: null, params: DEFAULT_KPI_PARAMS, today: s.today });
  }

  /** 3.1: open receivables at the period end over the amount billed in the 365 days to it, times 365. */
  private async dso(s: FopScope): Promise<FopMeasure> {
    const items = await this.facts(s, addDaysIso(s.period.end, -364));
    const open = items.reduce((a, i) => a.plus(i.openEnd), d(0));
    // A rejected payer amount moved to the patient is the same revenue billed once; its patient item is not new billing.
    const billed = items.filter((i) => !i.transferred).reduce((a, i) => a.plus(i.billedInPeriod), d(0));
    if (billed.isZero()) return none('Nothing was billed in the 365 days to the period end');
    return {
      status: 'COMPUTED', numerator: s4(open), denominator: s4(billed), value: v2(open.div(billed).times(365)), counts: { openItems: items.filter((i) => i.openEnd.gt(0)).length, window: `${addDaysIso(s.period.end, -364)} to ${s.period.end}` },
      rows: items.filter((i) => i.openEnd.gt(0)).sort((a, b) => b.openEnd.comparedTo(a.openEnd)).slice(0, ROWS).map((i) => ({ ref: i.ref, label: i.party === 'PAYER' ? i.debtorType : 'PATIENT', value: s4(i.openEnd), note: `invoiced ${i.baseDate}` })),
    };
  }

  /** 3.2: open balance on items invoiced more than 90 days before the period end, over all open balance. */
  private async over90(s: FopScope): Promise<FopMeasure> {
    const items = (await this.facts(s, s.period.start)).filter((i) => i.openEnd.gt(0));
    const total = items.reduce((a, i) => a.plus(i.openEnd), d(0));
    if (total.isZero()) return none('No open receivables at the period end');
    const cut = addDaysIso(s.period.end, -90);
    const aged = items.filter((i) => i.baseDate < cut);
    const agedSum = aged.reduce((a, i) => a.plus(i.openEnd), d(0));
    return {
      status: 'COMPUTED', numerator: s4(agedSum), denominator: s4(total), value: pctOf(agedSum, total), counts: { openItems: items.length, over90: aged.length },
      rows: aged.sort((a, b) => b.openEnd.comparedTo(a.openEnd)).slice(0, ROWS).map((i) => ({ ref: i.ref, label: i.party === 'PAYER' ? i.debtorType : 'PATIENT', value: s4(i.openEnd), ok: false, note: `invoiced ${i.baseDate}${i.disputed ? ', disputed' : ''}` })),
    };
  }

  /** 3.3: cash collected in the period on items due by its end, over what was collectible on them. */
  private async collectionEfficiency(s: FopScope): Promise<FopMeasure> {
    const items = (await this.facts(s, s.period.start)).filter((i) => i.dueDate <= s.period.end);
    let maturing = d(0);
    let collected = d(0);
    const rows: FopRow[] = [];
    for (const i of items) {
      const due = i.openStart.plus(i.billedInPeriod).minus(i.nonCash);
      if (due.lte(0) && i.collected.isZero()) continue;
      maturing = maturing.plus(Decimal.max(due, 0));
      collected = collected.plus(i.collected);
      rows.push({ ref: i.ref, label: i.party === 'PAYER' ? i.debtorType : 'PATIENT', value: s4(i.collected), ok: i.collected.gte(due), note: `due ${i.dueDate}, collectible ${s4(Decimal.max(due, 0))}` });
    }
    if (maturing.lte(0)) return none('Nothing fell due or was overdue in the period');
    return { status: 'COMPUTED', numerator: s4(collected), denominator: s4(maturing), value: pctOf(collected, maturing), counts: { items: rows.length }, rows: order(rows) };
  }

  // ───────────── 4. treasury ─────────────

  /**
   * 4.1: the weekly frozen forecasts whose first week ends in the period, each compared with the closing book cash at the
   * end of that week; differences and actual balances are summed before dividing (see forecastAccuracy).
   */
  private async forecastAccuracy(s: FopScope): Promise<FopMeasure> {
    const r = await this.snapshots.accuracyRows(s.companyId, s.period.start, s.period.end);
    const weeks = r.weeks.filter((w) => w.actual !== null);
    if (!weeks.length) return none('No frozen forecast has a first week ending in the period');
    const m = { absError: weeks.reduce((a, w) => a.plus(d(w.difference!).abs()), d(0)), actual: weeks.reduce((a, w) => a.plus(d(w.actual!).abs()), d(0)) };
    if (m.actual.isZero()) return none('Actual cash was zero at every week end', { weeks: weeks.length });
    const value = Decimal.max(0, d(100).minus(m.absError.div(m.actual).times(100)));
    return {
      status: 'COMPUTED', numerator: s4(m.absError), denominator: s4(m.actual), value: v2(value), counts: { weeks: weeks.length, currency: r.currency },
      rows: weeks.map((w) => ({ ref: `Week of ${w.asOf}`, label: `ends ${w.weekEnd}`, value: w.accuracy ?? undefined, ok: w.accuracy !== null && d(w.accuracy).gte(95), note: `forecast ${w.forecast}, actual ${w.actual}, difference ${w.difference}` })),
    };
  }

  /**
   * 4.2: accounts with an approved reconciliation to the cut-off, approved within 2 business days after it. An account
   * counts if it was registered by the cut-off or has statement lines dated on or before it (registered late, used earlier).
   */
  private async reconOnTime(s: FopScope): Promise<FopMeasure> {
    const cutoff = s.period.frequency === 'WEEKLY' ? addDaysIso(s.period.start, 4) : s.period.end;
    const deadline = addBusinessDays(cutoff, 2);
    const rows = await this.prisma.$queryRaw<{ code: string; name: string; kind: string; approved_on: Date | null; as_of: Date | null }[]>`
      SELECT b.code, b.name, b.kind::text,
             (SELECT MIN(r.decided_at)::date FROM cb_reconciliations r WHERE r.bank_account_id = b.id AND r.status = 'APPROVED' AND r.as_of_date >= ${cutoff}::date AND r.decided_at::date <= ${deadline}::date) AS approved_on,
             (SELECT MAX(r.as_of_date) FROM cb_reconciliations r WHERE r.bank_account_id = b.id AND r.status = 'APPROVED') AS as_of
        FROM cb_bank_accounts b
       WHERE b.company_id = ${s.companyId}::uuid AND b.active
         AND (b.created_at::date <= ${cutoff}::date OR EXISTS (SELECT 1 FROM cb_statement_lines l WHERE l.bank_account_id = b.id AND l.txn_date <= ${cutoff}::date))
         ${s.facilityId ? Prisma.sql`AND (b.facility_id IS NULL OR b.facility_id = ${s.facilityId}::uuid)` : Prisma.empty}
       ORDER BY b.code`;
    if (!rows.length) return none('No active bank, M-PESA, cash or card accounts at the cut-off');
    const ok = rows.filter((r) => r.approved_on).length;
    return {
      status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { cutoff, deadline, accounts: rows.length, onTime: ok },
      rows: order(rows.map((r) => ({ ref: r.code, label: r.name, ok: !!r.approved_on, note: r.approved_on ? `approved ${isoOf(r.approved_on)}` : `last approved reconciliation ${isoOf(r.as_of) ?? 'none'}${s.today <= deadline ? `; due by ${deadline}` : ''}` }))),
    };
  }

  /** 4.3: supplier payments paid in the period on or before the invoice due date. */
  private async paymentsOnTime(s: FopScope): Promise<FopMeasure> {
    const rows = await this.prisma.$queryRaw<{ run_no: string; payment_date: Date; due_date: Date; invoice_number: string; supplier: string; amount: Prisma.Decimal }[]>`
      SELECT r.run_no, r.payment_date, inv.due_date, inv.invoice_number, sup.name AS supplier, i.amount
        FROM ap_payment_run_items i JOIN ap_payment_runs r ON r.id = i.run_id JOIN ap_invoices inv ON inv.id = i.invoice_id JOIN suppliers sup ON sup.id = inv.supplier_id
       WHERE r.company_id = ${s.companyId}::uuid AND i.status = 'PAID' AND r.payment_date BETWEEN ${s.period.start}::date AND ${s.period.end}::date
         ${this.fac(s, Prisma.sql`inv.facility_id`)}`;
    if (!rows.length) return none('No supplier payments were paid in the period');
    const onTime = (r: (typeof rows)[number]) => isoOf(r.payment_date)! <= isoOf(r.due_date)!;
    const ok = rows.filter(onTime).length;
    return {
      status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { payments: rows.length, onTime: ok },
      rows: order(rows.map((r) => ({ ref: `${r.invoice_number} (${r.run_no})`, label: r.supplier, value: s4(dd(r.amount)), ok: onTime(r), note: `due ${isoOf(r.due_date)}, paid ${isoOf(r.payment_date)}` }))),
    };
  }

  // ───────────── 6. tariff ─────────────

  /** 6.1: active chargemaster services (added by the period end) with an approved price in force on the period end. */
  private async tariffCoverage(s: FopScope): Promise<FopMeasure> {
    const end = new Date(s.period.end);
    const services = await this.prisma.trfService.findMany({ where: { companyId: s.companyId, active: true, createdAt: { lt: new Date(Date.parse(s.period.end) + 86_400_000) } }, select: { id: true, code: true, name: true }, orderBy: { code: 'asc' } });
    if (!services.length) return none('The chargemaster has no active services');
    // The latest version for each payer and scheme, unless it ends the price.
    const latest = await this.prisma.trfPrice.findMany({ where: { companyId: s.companyId, effectiveFrom: { lte: end } }, select: { serviceId: true, ended: true }, distinct: ['serviceId', 'payerId', 'schemeCode'], orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }] });
    const priced = new Set(latest.filter((p) => !p.ended).map((p) => p.serviceId));
    const rows = services.map((x) => ({ ref: x.code, label: x.name, ok: priced.has(x.id), note: priced.has(x.id) ? 'approved price in force' : 'no approved price' }));
    const ok = rows.filter((r) => r.ok).length;
    return { status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { active: rows.length, priced: ok }, rows: order(rows) };
  }

  /** 6.2: departmental reviews due in the period (and already due) that were completed by the period end. */
  private async tariffReviews(s: FopScope): Promise<FopMeasure> {
    const last = s.period.end < s.today ? s.period.end : s.today;
    const reviews = await this.prisma.trfReview.findMany({
      where: { companyId: s.companyId, dueDate: { gte: new Date(s.period.start), lte: new Date(last) }, schedule: { active: true } },
      include: { schedule: { select: { departmentCode: true, name: true } } }, orderBy: { dueDate: 'asc' },
    });
    if (!reviews.length) return none('No departmental tariff review fell due in the period');
    const rows = reviews.map((r) => {
      const done = isoOf(r.completedOn);
      const ok = !!done && done <= s.period.end;
      return { ref: `${r.schedule.departmentCode} ${isoOf(r.dueDate)}`, label: r.schedule.name, ok, note: done ? `completed ${done}${done > isoOf(r.dueDate)! ? ' (late)' : ''}` : 'not completed' };
    });
    const ok = rows.filter((r) => r.ok).length;
    return { status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { due: rows.length, completed: ok }, rows: order(rows) };
  }

  /** 6.3: invoices issued in the period with a line billed above or below the approved tariff. */
  private async tariffBillingErrors(s: FopScope): Promise<FopMeasure> {
    const range = { gte: new Date(s.period.start), lte: new Date(s.period.end) };
    const invoices = await this.prisma.arInvoice.findMany({ where: { companyId: s.companyId, invoiceDate: range, ...(s.facilityId ? { facilityId: s.facilityId } : {}) }, select: { invoiceNumber: true }, distinct: ['invoiceNumber'] });
    if (!invoices.length) return none('No invoices were issued in the period');
    const ex = await this.prisma.trfPriceException.findMany({ where: { companyId: s.companyId, invoiceDate: range, result: { in: ['ABOVE_TARIFF', 'BELOW_TARIFF'] }, ...(s.facilityId ? { facilityId: s.facilityId } : {}) }, orderBy: { invoiceNumber: 'asc' } });
    const byInvoice = new Map<string, string[]>();
    for (const e of ex) byInvoice.set(e.invoiceNumber, [...(byInvoice.get(e.invoiceNumber) ?? []), `${e.serviceCode} billed ${e.billedPrice.toFixed(2)} vs ${e.tariffPrice?.toFixed(2)}`]);
    // Increment 26: claim lines the payer rejected as a price mismatch, on invoices issued in the period.
    const rejected = await this.prisma.claimLine.findMany({
      where: { rejectionCategory: 'PRICE_MISMATCH', claim: { companyId: s.companyId, invoice: { invoiceDate: range, ...(s.facilityId ? { facilityId: s.facilityId } : {}) } } },
      select: { rejectedAmount: true, claim: { select: { claimNumber: true, invoice: { select: { invoiceNumber: true } } } } },
    });
    const priceOnly = new Set(byInvoice.keys());
    for (const r of rejected) byInvoice.set(r.claim.invoice.invoiceNumber, [...(byInvoice.get(r.claim.invoice.invoiceNumber) ?? []), `claim ${r.claim.claimNumber}: ${s4(dd(r.rejectedAmount))} rejected for a price mismatch`]);
    const rows: FopRow[] = [...byInvoice.entries()].map(([no, list]) => ({ ref: no, ok: false, note: list.join('; ') }));
    return {
      status: 'COMPUTED', numerator: String(byInvoice.size), denominator: String(invoices.length), value: pctOf(d(byInvoice.size), d(invoices.length)),
      counts: { invoices: invoices.length, withPriceDifference: priceOnly.size, withPriceRejection: new Set(rejected.map((r) => r.claim.invoice.invoiceNumber)).size, lines: ex.length + rejected.length }, rows: order(rows),
    };
  }

  // ───────────── 5. accounting ─────────────

  /** 5.2: balance sheet accounts due for reconciliation in the periods ending in the month, reviewed and still matching the ledger. */
  private async reconsReviewed(s: FopScope): Promise<FopMeasure> {
    const periods = await this.prisma.fiscalPeriod.findMany({ where: { companyId: s.companyId, endDate: { gte: new Date(s.period.start), lte: new Date(s.period.end) } }, orderBy: { endDate: 'asc' } });
    if (!periods.length) return none('No fiscal period ends in this month');
    const rows: FopRow[] = [];
    for (const p of periods) {
      for (const r of (await this.recon.periodRows(this.prisma, p)).filter((x) => x.state !== 'NOT_DUE')) {
        rows.push({ ref: `${r.code} ${p.code}`, label: r.name, value: r.ledgerBalance, ok: r.state === 'REVIEWED', note: r.state === 'NOT_IN_REGISTER' ? 'not in the register' : r.state.toLowerCase().replace(/_/g, ' ') });
      }
    }
    if (!rows.length) return none('No balance sheet account was due for reconciliation');
    const ok = rows.filter((r) => r.ok).length;
    return { status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { accounts: rows.length, reviewed: ok }, rows: order(rows) };
  }

  /** 5.3: returns, tax payments and reports due in the month that were submitted by their due date. */
  private async reportsOnTime(s: FopScope): Promise<FopMeasure> {
    const items = await this.prisma.cmpDueItem.findMany({ where: { companyId: s.companyId, notApplicable: false, dueDate: { gte: new Date(s.period.start), lte: new Date(s.period.end) } }, include: { obligation: { select: { code: true, name: true } } }, orderBy: { dueDate: 'asc' } });
    const rows: FopRow[] = [];
    for (const i of items) {
      const st = dueState({ dueDate: isoOf(i.dueDate)!, submittedOn: isoOf(i.submittedOn) }, s.today);
      if (st === 'UPCOMING' || st === 'DUE_SOON') continue;
      rows.push({ ref: `${i.obligation.code} ${i.periodLabel}`, label: i.obligation.name, ok: st === 'SUBMITTED_ON_TIME', note: `due ${isoOf(i.dueDate)}${i.submittedOn ? `, submitted ${isoOf(i.submittedOn)}` : ', not submitted'}` });
    }
    if (!rows.length) return none(items.length ? 'Nothing due in the month has reached its due date yet' : 'Nothing on the compliance calendar is due in this month');
    const ok = rows.filter((r) => r.ok).length;
    return { status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { due: rows.length, onTime: ok, late: rows.filter((r) => r.note?.includes('submitted')).length - ok }, rows: order(rows) };
  }

  /** 5.1: business days after the period end until it was last closed (soft-closed or locked from open). */
  private async closeDays(s: FopScope): Promise<FopMeasure> {
    const periods = await this.prisma.fiscalPeriod.findMany({ where: { companyId: s.companyId, endDate: { gte: new Date(s.period.start), lte: new Date(s.period.end) } }, orderBy: { endDate: 'asc' } });
    if (!periods.length) return none('No fiscal period ends in this month');
    const rows: FopRow[] = [];
    let worst: number | null = null;
    for (const p of periods) {
      const end = isoOf(p.endDate)!;
      let closedOn: string | null = null;
      if (p.status !== 'OPEN') {
        const [ev] = await this.prisma.$queryRaw<{ on: Date }[]>`
          SELECT occurred_at AS on FROM audit_log
           WHERE entity_type = 'fiscal_period' AND entity_id = ${p.id} AND action IN ('PERIOD_SOFT_CLOSED', 'PERIOD_LOCKED') AND data->>'from' = 'OPEN'
           ORDER BY seq DESC LIMIT 1`;
        closedOn = ev ? ev.on.toISOString().slice(0, 10) : isoOf(p.closedAt);
      }
      if (!closedOn && s.today <= end) { rows.push({ ref: p.code, ok: true, note: 'period not yet ended' }); continue; }
      const days = businessDaysAfter(end, closedOn ?? s.today);
      worst = Math.max(worst ?? 0, days);
      rows.push({ ref: p.code, value: String(days), ok: !!closedOn, note: closedOn ? `closed ${closedOn}` : `still open (${days} business days so far)` });
    }
    if (worst === null) return none('The period has not ended yet', undefined);
    return { status: 'COMPUTED', numerator: String(worst), denominator: null, value: v2(d(worst)), counts: { periods: periods.length, open: rows.filter((r) => r.ok === false).length }, rows };
  }

  // ───────────── 7. payroll ─────────────

  private payrollMonth(s: FopScope) {
    return s.period.key; // payroll periods are coded YYYY-MM, as the monthly KPI period is
  }

  /** 7.1: 100 − discrepancies (adjustment batches and corrected versions) over the month's regular gross. */
  private async payrollAccuracy(s: FopScope): Promise<FopMeasure> {
    const month = this.payrollMonth(s);
    const rows = await this.prisma.$queryRaw<{ source_entity_id: string; batch_ref: string; batch_type: string; status: string; gross: Prisma.Decimal; correction: Prisma.Decimal | null; first_gross: Prisma.Decimal; versions: number }[]>`
      SELECT DISTINCT ON (b.source_entity_id) b.source_entity_id, b.batch_ref, b.batch_type::text, b.status::text, b.gross_total AS gross, b.correction_value AS correction,
             (SELECT f.gross_total FROM pr_batches f WHERE f.company_id = b.company_id AND f.source_entity_id = b.source_entity_id ORDER BY f.source_version ASC LIMIT 1) AS first_gross,
             (SELECT COUNT(*)::int FROM pr_batches f WHERE f.company_id = b.company_id AND f.source_entity_id = b.source_entity_id) AS versions
        FROM pr_batches b
       WHERE b.company_id = ${s.companyId}::uuid AND b.period_code = ${month} AND b.batch_type IN ('REGULAR', 'ADJUSTMENT')
         ${this.fac(s, Prisma.sql`b.facility_id`)}
       ORDER BY b.source_entity_id, b.source_version DESC`;
    const live = rows.filter((r) => r.status !== 'REVERSED');
    const regular = live.filter((r) => r.batch_type === 'REGULAR');
    const gross = regular.reduce((a, r) => a.plus(dd(r.gross)), d(0));
    if (gross.isZero()) return none(`No regular payroll for ${month}`);
    const out: FopRow[] = [];
    let disc = d(0);
    for (const r of regular) {
      // Corrected versions change the gross; PeopleTrack also reports corrections made before approval (Increment 26).
      const change = dd(r.gross).minus(dd(r.first_gross)).abs();
      const before = r.correction == null ? d(0) : dd(r.correction);
      const v = change.plus(before);
      disc = disc.plus(v);
      const parts = [r.versions > 1 ? `${r.versions} versions; gross ${s4(dd(r.first_gross))} → ${s4(dd(r.gross))}` : `gross ${s4(dd(r.gross))}`, before.gt(0) ? `corrections before approval ${s4(before)}` : null];
      out.push({ ref: r.batch_ref, label: 'regular', value: s4(v), ok: v.isZero(), note: parts.filter(Boolean).join('; ') });
    }
    for (const r of live.filter((x) => x.batch_type === 'ADJUSTMENT')) {
      const v = r.correction == null ? dd(r.gross).abs() : dd(r.correction);
      disc = disc.plus(v);
      out.push({ ref: r.batch_ref, label: 'adjustment', value: s4(v), ok: v.isZero(), note: r.correction == null ? `adjustment batch, gross ${s4(dd(r.gross))}` : `adjustment batch, corrections ${s4(v)} (gross ${s4(dd(r.gross))})` });
    }
    return { status: 'COMPUTED', numerator: s4(disc), denominator: s4(gross), value: v2(d(100).minus(disc.div(gross).times(100))), counts: { regularBatches: regular.length, adjustmentBatches: live.length - regular.length }, rows: order(out) };
  }

  /** 7.2: regular batches with a pay date in the period (and passed) whose payable lines were all paid by then. */
  private async payrollOnTime(s: FopScope): Promise<FopMeasure> {
    const rows = await this.prisma.$queryRaw<{ batch_ref: string; pay_date: Date; salary_date: Date | null; lines: number; late: number }[]>`
      WITH latest AS (
        SELECT DISTINCT ON (b.source_entity_id) b.* FROM pr_batches b
         WHERE b.company_id = ${s.companyId}::uuid AND b.batch_type = 'REGULAR' ${this.fac(s, Prisma.sql`b.facility_id`)}
         ORDER BY b.source_entity_id, b.source_version DESC
      )
      SELECT l.batch_ref, l.pay_date, l.salary_date,
             (SELECT COUNT(*)::int FROM pr_lines x WHERE x.batch_id = l.id AND x.status NOT IN ('NOT_PAYABLE', 'REVERSED')) AS lines,
             (SELECT COUNT(*)::int FROM pr_lines x WHERE x.batch_id = l.id AND x.status NOT IN ('NOT_PAYABLE', 'REVERSED')
                 AND NOT EXISTS (SELECT 1 FROM pr_pay_run_items i JOIN pr_pay_runs r ON r.id = i.run_id WHERE i.line_id = x.id AND i.status = 'PAID' AND r.pay_date <= COALESCE(l.salary_date, l.pay_date))) AS late
        FROM latest l
       WHERE l.status NOT IN ('REVERSED', 'SUPERSEDED') AND COALESCE(l.salary_date, l.pay_date) BETWEEN ${s.period.start}::date AND ${s.period.end}::date AND COALESCE(l.salary_date, l.pay_date) <= ${s.today}::date`;
    if (!rows.length) return none('No regular payroll salary date fell in the period (or it has not passed yet)');
    const ok = rows.filter((r) => r.late === 0).length;
    return {
      status: 'COMPUTED', numerator: String(ok), denominator: String(rows.length), value: pctOf(d(ok), d(rows.length)), counts: { batches: rows.length, onTime: ok },
      rows: order(rows.map((r) => ({ ref: r.batch_ref, ok: r.late === 0, note: `${r.salary_date ? `salary date ${isoOf(r.salary_date)}` : `pay date ${isoOf(r.pay_date)}`}; ${r.late ? `${r.late} of ${r.lines} employees not paid by then` : `all ${r.lines} employees paid on time`}` }))),
    };
  }

  /** 7.3: payroll expense posted from PeopleTrack plus doctors' fees expense, over revenue posted in the period. */
  private async payrollCostShare(s: FopScope): Promise<FopMeasure> {
    const fac = s.facilityId ? Prisma.sql`AND COALESCE(jl.facility_id, j.facility_id) = ${s.facilityId}::uuid` : Prisma.empty;
    const [r] = await this.prisma.$queryRaw<{ staff: Prisma.Decimal; doctors: Prisma.Decimal; revenue: Prisma.Decimal }[]>`
      SELECT
        COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND j.source = 'PEOPLETRACK' THEN jl.base_debit - jl.base_credit ELSE 0 END), 0) AS staff,
        COALESCE(SUM(CASE WHEN a.type = 'EXPENSE' AND j.source <> 'PEOPLETRACK' AND jl.account_id IN (SELECT m.account_id FROM account_mappings m WHERE m.company_id = ${s.companyId}::uuid AND m.mapping_key = 'DOCTOR_FEE_EXPENSE') THEN jl.base_debit - jl.base_credit ELSE 0 END), 0) AS doctors,
        COALESCE(SUM(CASE WHEN a.type = 'REVENUE' THEN jl.base_credit - jl.base_debit ELSE 0 END), 0) AS revenue
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = ${s.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date BETWEEN ${s.period.start}::date AND ${s.period.end}::date ${fac}`;
    const revenue = dd(r.revenue);
    if (revenue.lte(0)) return none('No revenue was posted in the period');
    const cost = dd(r.staff).plus(dd(r.doctors));
    return {
      status: 'COMPUTED', numerator: s4(cost), denominator: s4(revenue), value: pctOf(cost, revenue), counts: { staffCosts: s4(dd(r.staff)), doctorFees: s4(dd(r.doctors)), revenue: s4(revenue) },
      rows: [{ ref: 'Staff costs (PeopleTrack payroll)', value: s4(dd(r.staff)) }, { ref: "Doctors' professional fees", value: s4(dd(r.doctors)) }, { ref: 'Revenue', value: s4(revenue) }],
    };
  }

  // ───────────── 8. procurement ─────────────

  /** 8.1: working days from the requisition date to the PO date, for POs issued in the period against a requisition. */
  private async cycleTime(s: FopScope): Promise<FopMeasure> {
    const rows = await this.prisma.$queryRaw<{ po_number: string; order_date: Date; requisition_ref: string; req_date: Date | null }[]>`
      SELECT po.po_number, po.order_date, po.requisition_ref,
             (SELECT MIN(c.commit_date) FROM bg_commitments c WHERE c.company_id = po.company_id AND c.source = 'REQUISITION' AND c.requisition_ref = po.requisition_ref) AS req_date
        FROM purchase_orders po
       WHERE po.company_id = ${s.companyId}::uuid AND po.requisition_ref IS NOT NULL AND po.order_date BETWEEN ${s.period.start}::date AND ${s.period.end}::date
         ${this.fac(s, Prisma.sql`po.facility_id`)}`;
    const known = rows.filter((r) => r.req_date);
    if (!known.length) return none('No purchase orders were issued in the period against a known requisition', { withoutRequisition: rows.length });
    let total = 0;
    const out = known.map((r) => {
      const days = businessDaysAfter(isoOf(r.req_date)!, isoOf(r.order_date)!);
      total += days;
      return { ref: r.po_number, label: r.requisition_ref, value: String(days), note: `requisition ${isoOf(r.req_date)}, PO ${isoOf(r.order_date)}` } as FopRow;
    });
    out.sort((a, b) => Number(b.value) - Number(a.value));
    return { status: 'COMPUTED', numerator: String(total), denominator: String(known.length), value: v2(d(total).div(known.length)), counts: { purchaseOrders: known.length, requisitionNotFound: rows.length - known.length }, rows: out.slice(0, ROWS) };
  }

  /** 8.2: 1 − over-budget amount / current approved budget, for the budget covering the period end. */
  private async spendInBudget(s: FopScope): Promise<FopMeasure> {
    return this.prisma.tx(async (tx) => {
      const budget = await approvedBudgetFor(tx, s.companyId, new Date(s.period.end));
      if (!budget) return none('No approved budget covers the period end');
      const [figs, heads] = await Promise.all([voteHeadFigures(tx, budget), tx.voteHead.findMany({ where: { companyId: s.companyId }, select: { id: true, code: true, name: true } })]);
      const hm = new Map(heads.map((h) => [h.id, h]));
      let over = d(0);
      let total = d(0);
      const rows: FopRow[] = [];
      for (const f of figs) {
        const p = positionFigures(f);
        total = total.plus(p.current);
        if (p.available.lt(0)) {
          over = over.plus(p.available.neg());
          rows.push({ ref: hm.get(f.voteHeadId)?.code ?? f.voteHeadId, label: hm.get(f.voteHeadId)?.name, value: s4(p.available.neg()), ok: false, note: `budget ${s4(p.current)}, consumed ${s4(p.consumed)}` });
        }
      }
      if (total.lte(0)) return none('The approved budget is zero');
      rows.sort((a, b) => d(b.value!).comparedTo(d(a.value!)));
      return { status: 'COMPUTED' as const, numerator: s4(over), denominator: s4(total), value: v2(d(1).minus(over.div(total)).times(100)), counts: { budget: budget.id, voteHeadsOver: rows.length }, rows: rows.slice(0, ROWS) };
    });
  }

  /** 8.3: stock-out incidents for essential items over essential items requested, from SupplyTrack's monthly counts. */
  private async stockOutRate(s: FopScope): Promise<FopMeasure> {
    const months = monthsIn(s.period.start, s.period.end);
    const rows = await this.prisma.stockOutSummary.findMany({ where: { companyId: s.companyId, period: { in: months }, ...(s.facilityId ? { facilityId: s.facilityId } : {}) } });
    const requested = rows.reduce((a, r) => a + r.requested, 0);
    if (!requested) return none('SupplyTrack sent no stock-out count for the period');
    const incidents = rows.reduce((a, r) => a + r.incidents, 0);
    const items = new Map<string, { name: string; incidents: number; days: number }>();
    for (const r of rows) {
      for (const i of (r.items as { item_code: string; item_name: string; incidents: number; days_out?: number }[]) ?? []) {
        const a = items.get(i.item_code) ?? { name: i.item_name, incidents: 0, days: 0 };
        a.incidents += i.incidents; a.days += i.days_out ?? 0;
        items.set(i.item_code, a);
      }
    }
    return {
      status: 'COMPUTED', numerator: String(incidents), denominator: String(requested), value: pctOf(d(incidents), d(requested)),
      counts: { months: new Set(rows.map((r) => r.period)).size, facilities: new Set(rows.map((r) => r.facilityId)).size, itemsOut: items.size },
      rows: [...items.entries()].sort((a, b) => b[1].incidents - a[1].incidents).slice(0, ROWS).map(([code, a]) => ({ ref: code, label: a.name, value: String(a.incidents), ok: false, note: a.days ? `${a.days} day(s) out of stock` : undefined })),
    };
  }
}
