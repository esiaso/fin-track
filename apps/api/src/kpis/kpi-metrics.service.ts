import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { claimComplexity, d, Decimal, KpiParams, KpiRole, pct, workingDays } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';

/** One measured KPI: the ratio parts, what was left out and a sample of the records behind it (for review and appeals). */
export interface Measure {
  numerator: string | null;
  denominator: string | null;
  actual: string | null;
  excluded: number;
  evidence: { sample: { ref: string; value?: string; ok?: boolean; note?: string }[]; counts?: Record<string, number | string> };
}

export interface MeasureScope {
  companyId: string;
  facilityId?: string | null;
  from: string;
  to: string;
  /** The officer being measured; null for a team (manager) scorecard. */
  subjectUserId: string | null;
  params: KpiParams;
  today: string;
}

const DAY = 86_400_000;
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const isoOf = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : null);
const dd = (x: Prisma.Decimal | string | number | null | undefined) => d(x == null ? 0 : x.toString());
const s4 = (x: Decimal) => x.toFixed(4);
const SAMPLE = 25;
/** Debtor types whose bills go through the claims process (the others are billed directly). */
const CLAIMED_TYPES = ['SHA', 'PRIVATE_INSURER'];

function ratio(num: Decimal, den: Decimal, excluded = 0, sample: Measure['evidence']['sample'] = [], counts?: Measure['evidence']['counts']): Measure {
  return { numerator: s4(num), denominator: s4(den), actual: pct(num, den), excluded, evidence: { sample: sample.slice(0, SAMPLE), counts } };
}
const none = (why: string): Measure => ({ numerator: null, denominator: null, actual: null, excluded: 0, evidence: { sample: [], counts: { note: why } } });

export interface ItemFacts {
  id: string;
  /** Invoice date (or, for an amount moved from a payer to a patient, the date it was moved). */
  baseDate: string;
  /** The item was created by moving a rejected payer amount to the patient. */
  transferred: boolean;
  party: 'PAYER' | 'PATIENT';
  payerId: string | null;
  debtorType: string;
  dueDate: string;
  disputed: boolean;
  billedInPeriod: Decimal;
  openStart: Decimal;
  openEnd: Decimal;
  collected: Decimal;
  nonCash: Decimal;
  pendingStart: boolean;
  pendingEnd: boolean;
  ref: string;
}

interface Assignment {
  payerId: string | null;
  debtorType: string | null;
  patients: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
}

/**
 * Computes KPI actuals from the sub-ledgers. Everything is measured as at period dates (not "today") so a
 * scorecard recomputed later gives the same answer for the same data. See KPI_CATALOGUE for the definitions.
 */
@Injectable()
export class KpiMetricsService {
  constructor(private readonly prisma: PrismaService) {}

  async measure(role: KpiRole, s: MeasureScope): Promise<Map<string, Measure>> {
    switch (role) {
      case 'DEBT_MANAGER':
        return this.debtManager(s);
      case 'DEBT_OFFICER':
        return this.debtOfficer(s);
      case 'CLAIMS_MANAGER':
        return this.claimsManager(s);
      case 'CLAIMS_OFFICER':
        return this.claimsOfficer(s);
    }
  }

  // ───────────── receivables facts ─────────────

  /** Per item: open balance just before the period and at its end, cash collected and non-cash reductions in the period. */
  async itemFacts(s: MeasureScope): Promise<ItemFacts[]> {
    const start = addDays(s.from, -1);
    const rows = await this.prisma.$queryRaw<
      { id: string; party: 'PAYER' | 'PATIENT'; payer_id: string | null; debtor_type: string; due_date: Date; control_state: string; base_date: Date; amount: Prisma.Decimal; invoice_number: string; transferred: boolean;
        alloc_s: Prisma.Decimal; alloc_e: Prisma.Decimal; cred_s: Prisma.Decimal; cred_e: Prisma.Decimal; wo_s: Prisma.Decimal; wo_e: Prisma.Decimal; tr_s: Prisma.Decimal; tr_e: Prisma.Decimal;
        coll: Prisma.Decimal; pend_s: boolean; pend_e: boolean }[]
    >`
      WITH it AS (
        SELECT i.id, i.party, i.payer_id, i.debtor_type::text, i.due_date, i.control_state::text, i.amount, inv.invoice_number, i.transferred_from_id IS NOT NULL AS transferred,
               CASE WHEN i.transferred_from_id IS NULL THEN inv.invoice_date ELSE i.created_at::date END AS base_date
          FROM ar_items i JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE i.company_id = ${s.companyId}::uuid AND i.status <> 'REVERSED' AND i.currency = (SELECT base_currency FROM companies WHERE id = ${s.companyId}::uuid)
           ${s.facilityId ? Prisma.sql`AND inv.facility_id = ${s.facilityId}::uuid` : Prisma.empty}
      )
      SELECT it.*,
        (SELECT COALESCE(SUM(a.amount), 0) FROM ar_allocations a JOIN ar_remittances r ON r.id = a.remittance_id
          WHERE a.item_id = it.id AND r.received_date <= ${start}::date AND (a.reversed_at IS NULL OR a.reversed_at::date > ${start}::date)) AS alloc_s,
        (SELECT COALESCE(SUM(a.amount), 0) FROM ar_allocations a JOIN ar_remittances r ON r.id = a.remittance_id
          WHERE a.item_id = it.id AND r.received_date <= ${s.to}::date AND (a.reversed_at IS NULL OR a.reversed_at::date > ${s.to}::date)) AS alloc_e,
        (SELECT COALESCE(SUM(l.amount), 0) FROM ar_credit_note_lines l JOIN ar_credit_notes n ON n.id = l.credit_note_id WHERE l.item_id = it.id AND n.credit_date <= ${start}::date) AS cred_s,
        (SELECT COALESCE(SUM(l.amount), 0) FROM ar_credit_note_lines l JOIN ar_credit_notes n ON n.id = l.credit_note_id WHERE l.item_id = it.id AND n.credit_date <= ${s.to}::date) AS cred_e,
        (SELECT COALESCE(SUM(w.amount), 0) FROM ar_write_offs w WHERE w.item_id = it.id AND w.status = 'POSTED' AND w.decided_at::date <= ${start}::date) AS wo_s,
        (SELECT COALESCE(SUM(w.amount), 0) FROM ar_write_offs w WHERE w.item_id = it.id AND w.status = 'POSTED' AND w.decided_at::date <= ${s.to}::date) AS wo_e,
        (SELECT COALESCE(SUM(c.amount), 0) FROM ar_items c WHERE c.transferred_from_id = it.id AND c.status <> 'REVERSED' AND c.created_at::date <= ${start}::date) AS tr_s,
        (SELECT COALESCE(SUM(c.amount), 0) FROM ar_items c WHERE c.transferred_from_id = it.id AND c.status <> 'REVERSED' AND c.created_at::date <= ${s.to}::date) AS tr_e,
        (SELECT COALESCE(SUM(CASE WHEN r.received_date BETWEEN ${s.from}::date AND ${s.to}::date THEN a.amount ELSE 0 END), 0)
              - COALESCE(SUM(CASE WHEN a.reversed_at::date BETWEEN ${s.from}::date AND ${s.to}::date THEN a.amount ELSE 0 END), 0)
           FROM ar_allocations a JOIN ar_remittances r ON r.id = a.remittance_id WHERE a.item_id = it.id) AS coll,
        EXISTS (SELECT 1 FROM ar_claim_lines cl JOIN ar_claims c ON c.id = cl.claim_id WHERE cl.item_id = it.id AND c.status <> 'CLOSED'
                 AND c.first_submitted_date <= ${start}::date AND (c.adjudicated_at IS NULL OR c.adjudicated_at > ${start}::date)) AS pend_s,
        EXISTS (SELECT 1 FROM ar_claim_lines cl JOIN ar_claims c ON c.id = cl.claim_id WHERE cl.item_id = it.id AND c.status <> 'CLOSED'
                 AND c.first_submitted_date <= ${s.to}::date AND (c.adjudicated_at IS NULL OR c.adjudicated_at > ${s.to}::date)) AS pend_e
      FROM it`;
    return rows.map((r) => {
      const base = isoOf(r.base_date)!;
      const amt = dd(r.amount);
      const openAt = (on: string, alloc: Prisma.Decimal, cred: Prisma.Decimal, wo: Prisma.Decimal, tr: Prisma.Decimal) =>
        base <= on ? Decimal.max(0, amt.minus(dd(alloc)).minus(dd(cred)).minus(dd(wo)).minus(dd(tr))) : d(0);
      const openStart = openAt(start, r.alloc_s, r.cred_s, r.wo_s, r.tr_s);
      const openEnd = openAt(s.to, r.alloc_e, r.cred_e, r.wo_e, r.tr_e);
      const nonCash = dd(r.cred_e).minus(dd(r.cred_s)).plus(dd(r.wo_e)).minus(dd(r.wo_s)).plus(dd(r.tr_e)).minus(dd(r.tr_s));
      return {
        id: r.id, baseDate: base, transferred: r.transferred, party: r.party, payerId: r.payer_id, debtorType: r.debtor_type, dueDate: isoOf(r.due_date)!, disputed: r.control_state === 'DISPUTED',
        billedInPeriod: base >= s.from && base <= s.to ? amt : d(0), openStart, openEnd, collected: dd(r.coll), nonCash,
        pendingStart: r.pend_s, pendingEnd: r.pend_e, ref: r.invoice_number,
      };
    });
  }

  /** Receipts in the period and whether each was fully allocated within the SLA. */
  private async receiptsOnTime(s: MeasureScope, party?: 'PAYER') {
    const rows = await this.prisma.$queryRaw<{ id: string; reference: string; received_date: Date; amount: Prisma.Decimal; refunded: Prisma.Decimal; allocated_in_sla: Prisma.Decimal }[]>`
      SELECT r.id, r.reference, r.received_date, r.amount, r.amount_refunded AS refunded,
             (SELECT COALESCE(SUM(a.amount), 0) FROM ar_allocations a WHERE a.remittance_id = r.id
                AND a.created_at::date <= r.received_date + ${s.params.remittanceReconDays}::int AND (a.reversed_at IS NULL)) AS allocated_in_sla
        FROM ar_remittances r
       WHERE r.company_id = ${s.companyId}::uuid AND r.received_date BETWEEN ${s.from}::date AND ${s.to}::date
         ${party ? Prisma.sql`AND r.party = 'PAYER'` : Prisma.empty}
         ${s.facilityId ? Prisma.sql`AND (r.facility_id IS NULL OR r.facility_id = ${s.facilityId}::uuid)` : Prisma.empty}`;
    let ok = 0;
    let n = 0;
    let excluded = 0;
    const sample: Measure['evidence']['sample'] = [];
    for (const r of rows) {
      const due = dd(r.amount).minus(dd(r.refunded));
      if (due.lte(0)) { excluded++; continue; }
      n++;
      const good = dd(r.allocated_in_sla).gte(due);
      if (good) ok++;
      sample.push({ ref: r.reference, value: s4(due), ok: good, note: `received ${isoOf(r.received_date)}` });
    }
    sample.sort((a, b) => Number(a.ok) - Number(b.ok));
    return ratio(d(ok), d(n), excluded, sample, { receipts: n, onTime: ok });
  }

  private async promises(s: MeasureScope, createdBy?: string) {
    const rows = await this.prisma.promiseToPay.findMany({
      where: { companyId: s.companyId, promisedDate: { gte: new Date(s.from), lte: new Date(s.to) }, createdBy },
      select: { id: true, status: true, promisedDate: true, amount: true, patientRef: true, payerId: true },
    });
    let kept = 0;
    let n = 0;
    let excluded = 0;
    const sample: Measure['evidence']['sample'] = [];
    for (const p of rows) {
      const due = isoOf(p.promisedDate)!;
      // Cancelled promises, and promises not yet due (open, due today or later), are not judged.
      if (p.status === 'CANCELLED' || (p.status === 'OPEN' && due >= s.today)) { excluded++; continue; }
      n++;
      if (p.status === 'KEPT') kept++;
      sample.push({ ref: `${p.payerId ? 'payer' : 'patient ' + (p.patientRef ?? '')} ${due}`.trim(), value: s4(dd(p.amount)), ok: p.status === 'KEPT' });
    }
    return ratio(d(kept), d(n), excluded, sample, { due: n, kept });
  }

  // ───────────── debt manager ─────────────

  private async debtManager(s: MeasureScope) {
    const out = new Map<string, Measure>();
    const items = await this.itemFacts(s);
    const days = (Date.parse(s.to) - Date.parse(s.from)) / DAY + 1;

    // CEI on items not waiting on the payer at period end.
    const cei = items.filter((i) => !i.pendingEnd);
    const opening = cei.reduce((a, i) => a.plus(i.openStart), d(0));
    const billed = cei.reduce((a, i) => a.plus(i.billedInPeriod), d(0));
    const nonCash = cei.reduce((a, i) => a.plus(i.nonCash), d(0));
    const closingCurrent = cei.filter((i) => i.dueDate >= s.to).reduce((a, i) => a.plus(i.openEnd), d(0));
    const collected = cei.reduce((a, i) => a.plus(i.collected), d(0));
    const den = opening.plus(billed).minus(nonCash).minus(closingCurrent);
    out.set('DM_CEI', den.gt(0) ? ratio(collected, den, items.length - cei.length, [], { opening: s4(opening), billed: s4(billed), nonCash: s4(nonCash), closingCurrent: s4(closingCurrent), collected: s4(collected) }) : none('Nothing was collectible in the period'));

    const overdueAt = (i: ItemFacts, on: string, open: Decimal, pending: boolean) => (!i.disputed && !pending && i.dueDate < on ? open : d(0));
    const ovStart = items.reduce((a, i) => a.plus(overdueAt(i, s.from, i.openStart, i.pendingStart)), d(0));
    const ovEnd = items.reduce((a, i) => a.plus(overdueAt(i, addDays(s.to, 1), i.openEnd, i.pendingEnd)), d(0));
    const excludedOv = items.filter((i) => i.disputed || i.pendingEnd).length;
    out.set('DM_OVERDUE_REDUCTION', ovStart.gt(0) ? ratio(ovStart.minus(ovEnd), ovStart, excludedOv, [], { overdueStart: s4(ovStart), overdueEnd: s4(ovEnd) }) : none('Nothing was overdue at the start of the period'));

    const closing = items.reduce((a, i) => a.plus(i.openEnd), d(0));
    const billedAll = items.reduce((a, i) => a.plus(i.billedInPeriod), d(0));
    out.set('DM_DSO', billedAll.gt(0)
      ? { numerator: s4(closing.times(days)), denominator: s4(billedAll), actual: closing.times(days).div(billedAll).toDecimalPlaces(2).toFixed(2), excluded: 0, evidence: { sample: [], counts: { closing: s4(closing), billed: s4(billedAll), days } } }
      : none('Nothing was billed in the period'));

    const agedCut = addDays(s.to, -s.params.agedDays);
    const inScope = items.filter((i) => !i.disputed && !i.pendingEnd && i.openEnd.gt(0));
    const aged = inScope.filter((i) => i.dueDate < agedCut);
    const agedSum = aged.reduce((a, i) => a.plus(i.openEnd), d(0));
    const totalSum = inScope.reduce((a, i) => a.plus(i.openEnd), d(0));
    out.set('DM_AGED_SHARE', totalSum.gt(0)
      ? ratio(agedSum, totalSum, items.filter((i) => i.openEnd.gt(0)).length - inScope.length, aged.sort((a, b) => b.openEnd.comparedTo(a.openEnd)).map((i) => ({ ref: i.ref, value: s4(i.openEnd), note: `due ${i.dueDate}` })))
      : none('No open balance at period end'));

    out.set('DM_RECON', await this.receiptsOnTime(s));

    const officers = await this.officers(s.companyId, 'DEBT_OFFICER');
    const wd = workingDays(s.from, s.to);
    if (!officers.length || !wd) out.set('DM_PRODUCTIVITY', none('No debt officers or no working days'));
    else {
      const n = await this.prisma.collectionActivity.count({ where: { companyId: s.companyId, createdBy: { in: officers }, createdAt: { gte: new Date(s.from + 'T00:00:00Z'), lt: new Date(addDays(s.to, 1) + 'T00:00:00Z') } } });
      const den = d(officers.length * wd);
      out.set('DM_PRODUCTIVITY', { numerator: String(n), denominator: s4(den), actual: d(n).div(den).toDecimalPlaces(2).toFixed(2), excluded: 0, evidence: { sample: [], counts: { activities: n, officers: officers.length, workingDays: wd } } });
    }
    out.set('DM_PTP', await this.promises(s));
    return out;
  }

  // ───────────── debt officer ─────────────

  private async debtOfficer(s: MeasureScope) {
    const out = new Map<string, Measure>();
    const user = s.subjectUserId!;
    const portfolio = await this.assignments(s.companyId, user, 'DEBT_OFFICER', s);
    const matches = (a: Assignment, it: { party: string; payerId: string | null; debtorType: string }, on: string) =>
      a.effectiveFrom <= on && (!a.effectiveTo || a.effectiveTo >= on) &&
      ((a.payerId && it.payerId === a.payerId) || (a.debtorType && it.party === 'PAYER' && it.debtorType === a.debtorType) || (a.patients && it.party === 'PATIENT'));

    if (!portfolio.length) out.set('DO_COLLECTED', none('No portfolio assigned for the period'));
    else {
      const allocs = await this.prisma.$queryRaw<{ amount: Prisma.Decimal; received_date: Date; reversed_on: Date | null; party: string; payer_id: string | null; debtor_type: string; reference: string }[]>`
        SELECT a.amount, r.received_date, a.reversed_at::date AS reversed_on, i.party::text, i.payer_id, i.debtor_type::text, r.reference
          FROM ar_allocations a JOIN ar_remittances r ON r.id = a.remittance_id JOIN ar_items i ON i.id = a.item_id JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE i.company_id = ${s.companyId}::uuid AND i.currency = (SELECT base_currency FROM companies WHERE id = ${s.companyId}::uuid)
           AND (r.received_date BETWEEN ${s.from}::date AND ${s.to}::date OR a.reversed_at::date BETWEEN ${s.from}::date AND ${s.to}::date)
           ${s.facilityId ? Prisma.sql`AND inv.facility_id = ${s.facilityId}::uuid` : Prisma.empty}`;
      let total = d(0);
      const byRef = new Map<string, Decimal>();
      for (const a of allocs) {
        const rec = isoOf(a.received_date)!;
        const it = { party: a.party, payerId: a.payer_id, debtorType: a.debtor_type };
        if (!portfolio.some((p) => matches(p, it, rec))) continue;
        let v = d(0);
        if (rec >= s.from && rec <= s.to) v = v.plus(dd(a.amount));
        const rev = isoOf(a.reversed_on);
        if (rev && rev >= s.from && rev <= s.to) v = v.minus(dd(a.amount));
        total = total.plus(v);
        byRef.set(a.reference, (byRef.get(a.reference) ?? d(0)).plus(v));
      }
      out.set('DO_COLLECTED', { numerator: s4(total), denominator: null, actual: s4(total), excluded: 0, evidence: { sample: [...byRef].sort((a, b) => b[1].comparedTo(a[1])).slice(0, SAMPLE).map(([ref, v]) => ({ ref, value: s4(v) })), counts: { receipts: byRef.size } } });
    }

    // Follow-ups: next actions due in the period, honoured by a later activity on the same debtor by the due date + grace.
    const acts = await this.prisma.collectionActivity.findMany({ where: { companyId: s.companyId, createdBy: user, nextActionDate: { gte: new Date(s.from), lte: new Date(s.to) } }, orderBy: { createdAt: 'asc' } });
    if (!acts.length) out.set('DO_FOLLOW_UP_SLA', none('No next actions fell due in the period'));
    else {
      let ok = 0;
      const sample: Measure['evidence']['sample'] = [];
      for (const a of acts) {
        const due = isoOf(a.nextActionDate)!;
        const later = await this.prisma.collectionActivity.findFirst({
          where: { companyId: s.companyId, party: a.party, payerId: a.payerId, patientRef: a.patientRef, createdAt: { gt: a.createdAt, lt: new Date(addDays(due, s.params.followUpGraceDays + 1) + 'T00:00:00Z') } },
          select: { id: true },
        });
        if (later) ok++;
        sample.push({ ref: `${a.type} ${isoOf(a.createdAt)} → ${due}`, ok: !!later });
      }
      sample.sort((x, y) => Number(x.ok) - Number(y.ok));
      out.set('DO_FOLLOW_UP_SLA', ratio(d(ok), d(acts.length), 0, sample, { due: acts.length, onTime: ok }));
    }

    out.set('DO_PTP', await this.promises(s, user));

    // Disputes whose SLA ended in the period.
    const sla = s.params.disputeSlaDays;
    const disputes = await this.prisma.arDispute.findMany({
      where: { companyId: s.companyId, openedBy: user, createdAt: { gte: new Date(addDays(s.from, -sla) + 'T00:00:00Z'), lt: new Date(addDays(s.to, -sla + 1) + 'T00:00:00Z') } },
      include: { invoice: { select: { invoiceNumber: true, facilityId: true } } },
    });
    const inFac = disputes.filter((x) => !s.facilityId || x.invoice.facilityId === s.facilityId);
    if (!inFac.length) out.set('DO_DISPUTES', none('No dispute reached its SLA in the period'));
    else {
      let ok = 0;
      const sample = inFac.map((x) => {
        const deadline = addDays(isoOf(x.createdAt)!, sla);
        const good = x.status === 'RESOLVED' && !!x.resolvedAt && isoOf(x.resolvedAt)! <= deadline;
        if (good) ok++;
        return { ref: x.invoice.invoiceNumber, value: s4(dd(x.amount)), ok: good, note: `SLA ${deadline}` };
      });
      out.set('DO_DISPUTES', ratio(d(ok), d(inFac.length), 0, sample.sort((a, b) => Number(a.ok) - Number(b.ok))));
    }
    return out;
  }

  // ───────────── claims ─────────────

  private async claims(s: MeasureScope) {
    const lookback = addDays(s.from, -s.params.rejectionResolutionDays);
    return this.prisma.$queryRaw<
      { id: string; claim_number: string; payer_id: string; first_submitted_date: Date; invoice_date: Date; adjudicated_at: Date | null; status: string; claimed: Prisma.Decimal; approved: Prisma.Decimal; rejected: Prisma.Decimal;
        query_count: number; resubmit_count: number; line_count: number; submitted_by: string | null; rejected_at: Date | null; resolved_at: Date | null; transfer_on: Date | null; write_off_on: Date | null }[]
    >`
      SELECT c.id, c.claim_number, c.payer_id, c.first_submitted_date, inv.invoice_date, c.adjudicated_at, c.status::text,
             c.claimed_amount AS claimed, c.approved_amount AS approved, c.rejected_amount AS rejected, c.query_count, c.resubmit_count, c.line_count,
             c.submitted_by, c.rejected_at, c.rejection_resolved_at AS resolved_at,
             (SELECT MIN(t.created_at::date) FROM ar_claim_lines cl JOIN ar_items t ON t.transferred_from_id = cl.item_id WHERE cl.claim_id = c.id AND t.status <> 'REVERSED' AND t.created_at::date >= c.rejected_at) AS transfer_on,
             (SELECT MIN(w.decided_at::date) FROM ar_claim_lines cl JOIN ar_write_offs w ON w.item_id = cl.item_id WHERE cl.claim_id = c.id AND w.status = 'POSTED' AND w.decided_at::date >= c.rejected_at) AS write_off_on
        FROM ar_claims c JOIN ar_invoices inv ON inv.id = c.invoice_id
       WHERE c.company_id = ${s.companyId}::uuid AND inv.currency = (SELECT base_currency FROM companies WHERE id = ${s.companyId}::uuid) AND c.first_submitted_date <= ${s.to}::date
         AND (c.first_submitted_date >= ${s.from}::date OR c.adjudicated_at >= ${s.from}::date OR c.rejected_at >= ${lookback}::date)
         ${s.facilityId ? Prisma.sql`AND inv.facility_id = ${s.facilityId}::uuid` : Prisma.empty}`;
  }

  private claimMeasures(s: MeasureScope, claims: Awaited<ReturnType<KpiMetricsService['claims']>>) {
    const inP = (x: Date | null) => !!x && isoOf(x)! >= s.from && isoOf(x)! <= s.to;
    const submitted = claims.filter((c) => inP(c.first_submitted_date));
    const adjudicated = claims.filter((c) => inP(c.adjudicated_at));
    const sla = s.params.claimSubmissionSlaDays;
    const onTime = (c: (typeof claims)[number]) => (Date.parse(isoOf(c.first_submitted_date)!) - Date.parse(isoOf(c.invoice_date)!)) / DAY <= sla;
    const timely = submitted.length
      ? ratio(d(submitted.filter(onTime).length), d(submitted.length), 0, submitted.map((c) => ({ ref: c.claim_number, ok: onTime(c), note: `invoiced ${isoOf(c.invoice_date)}, submitted ${isoOf(c.first_submitted_date)}` })).sort((a, b) => Number(a.ok) - Number(b.ok)))
      : none('No claims first submitted in the period');
    const claimedAdj = adjudicated.reduce((a, c) => a.plus(dd(c.claimed)), d(0));
    const approvedAdj = adjudicated.reduce((a, c) => a.plus(dd(c.approved)), d(0));
    const rejectedAdj = adjudicated.reduce((a, c) => a.plus(dd(c.rejected)), d(0));
    const pending = claims.filter((c) => !c.adjudicated_at && c.status !== 'CLOSED').length;
    const adjSample = (ok: (c: (typeof claims)[number]) => boolean) => adjudicated.map((c) => ({ ref: c.claim_number, value: s4(dd(c.rejected)), ok: ok(c), note: c.status })).sort((a, b) => Number(a.ok) - Number(b.ok));
    return { submitted, adjudicated, timely, claimedAdj, approvedAdj, rejectedAdj, pending, adjSample };
  }

  private async claimsManager(s: MeasureScope) {
    const out = new Map<string, Measure>();
    const claims = await this.claims(s);
    const m = this.claimMeasures(s, claims);
    out.set('CM_SUBMISSION_SLA', m.timely);
    const firstPass = (c: (typeof claims)[number]) => c.query_count === 0 && c.resubmit_count === 0 && c.status !== 'REJECTED';
    out.set('CM_FIRST_PASS', m.adjudicated.length ? ratio(d(m.adjudicated.filter(firstPass).length), d(m.adjudicated.length), m.pending, m.adjSample(firstPass)) : none('No claims adjudicated in the period'));
    out.set('CM_REJECTION_RATE', m.claimedAdj.gt(0) ? ratio(m.rejectedAdj, m.claimedAdj, m.pending, m.adjSample((c) => dd(c.rejected).isZero())) : none('No claims adjudicated in the period'));

    // Unclaimed backlog at period end: payer-share items of claimed debtor types not on any claim submitted by then.
    const backlog = await this.prisma.$queryRaw<{ invoice_number: string; invoice_date: Date; amount: Prisma.Decimal }[]>`
      SELECT inv.invoice_number, inv.invoice_date, i.amount
        FROM ar_items i JOIN ar_invoices inv ON inv.id = i.invoice_id
       WHERE i.company_id = ${s.companyId}::uuid AND i.party = 'PAYER' AND i.transferred_from_id IS NULL AND i.status <> 'REVERSED' AND i.currency = (SELECT base_currency FROM companies WHERE id = ${s.companyId}::uuid)
         AND i.debtor_type::text IN (${Prisma.join(CLAIMED_TYPES)}) AND inv.invoice_date <= ${s.to}::date
         ${s.facilityId ? Prisma.sql`AND inv.facility_id = ${s.facilityId}::uuid` : Prisma.empty}
         AND NOT EXISTS (SELECT 1 FROM ar_claim_lines cl JOIN ar_claims c ON c.id = cl.claim_id WHERE cl.item_id = i.id AND c.first_submitted_date <= ${s.to}::date)`;
    const cut = addDays(s.to, -s.params.claimSubmissionSlaDays);
    const late = backlog.filter((b) => isoOf(b.invoice_date)! < cut);
    const totalB = backlog.reduce((a, b) => a.plus(dd(b.amount)), d(0));
    const lateB = late.reduce((a, b) => a.plus(dd(b.amount)), d(0));
    out.set('CM_BACKLOG', totalB.gt(0) ? ratio(lateB, totalB, 0, late.map((b) => ({ ref: b.invoice_number, value: s4(dd(b.amount)), note: `invoiced ${isoOf(b.invoice_date)}` })), { unclaimed: backlog.length, pastSla: late.length }) : { numerator: '0.0000', denominator: '0.0000', actual: '0.00', excluded: 0, evidence: { sample: [], counts: { unclaimed: 0 } } });

    out.set('CM_REMIT_RECON', await this.receiptsOnTime(s, 'PAYER'));

    const days = s.params.rejectionResolutionDays;
    const due = claims.filter((c) => c.rejected_at && addDays(isoOf(c.rejected_at)!, days) >= s.from && addDays(isoOf(c.rejected_at)!, days) <= s.to);
    if (!due.length) out.set('CM_REJECTION_RESOLUTION', none('No rejection reached its 30 days in the period'));
    else {
      let ok = 0;
      const sample = due.map((c) => {
        const deadline = addDays(isoOf(c.rejected_at)!, days);
        const when = [c.resolved_at, c.transfer_on, c.write_off_on].map(isoOf).filter((x): x is string => !!x).sort()[0];
        const good = !!when && when <= deadline;
        if (good) ok++;
        return { ref: c.claim_number, value: s4(dd(c.rejected)), ok: good, note: when ? `resolved ${when}` : `due ${deadline}` };
      });
      out.set('CM_REJECTION_RESOLUTION', ratio(d(ok), d(due.length), 0, sample.sort((a, b) => Number(a.ok) - Number(b.ok))));
    }
    return out;
  }

  private async claimsOfficer(s: MeasureScope) {
    const out = new Map<string, Measure>();
    const user = s.subjectUserId!;
    const portfolio = await this.assignments(s.companyId, user, 'CLAIMS_OFFICER', s);
    const all = await this.claims(s);
    // Attribution: the submitting officer; claims with no known submitter fall to the officer assigned to the payer.
    const mine = all.filter((c) => c.submitted_by === user || (!c.submitted_by && portfolio.some((p) => p.payerId === c.payer_id && p.effectiveFrom <= isoOf(c.first_submitted_date)! && (!p.effectiveTo || p.effectiveTo >= isoOf(c.first_submitted_date)!))));
    const m = this.claimMeasures(s, mine);
    const wd = workingDays(s.from, s.to);
    const weighted = m.submitted.reduce((a, c) => a + claimComplexity(c.line_count || 1), 0);
    out.set('CO_THROUGHPUT', wd ? { numerator: weighted.toFixed(4), denominator: String(wd), actual: d(weighted).div(wd).toDecimalPlaces(2).toFixed(2), excluded: 0, evidence: { sample: m.submitted.slice(0, SAMPLE).map((c) => ({ ref: c.claim_number, value: claimComplexity(c.line_count || 1).toFixed(2) })), counts: { claims: m.submitted.length, workingDays: wd } } } : none('No working days'));
    const notQueried = (c: (typeof all)[number]) => c.query_count === 0;
    out.set('CO_COMPLETENESS', m.adjudicated.length ? ratio(d(m.adjudicated.filter(notQueried).length), d(m.adjudicated.length), m.pending, m.adjSample(notQueried)) : none('No claims adjudicated in the period'));
    out.set('CO_ACCURACY', m.claimedAdj.gt(0) ? ratio(m.approvedAdj, m.claimedAdj, m.pending, m.adjSample((c) => dd(c.rejected).isZero())) : none('No claims adjudicated in the period'));
    out.set('CO_TIMELY', m.timely);
    out.set('CO_REWORK', m.submitted.length ? ratio(d(m.submitted.filter((c) => c.resubmit_count > 0).length), d(m.submitted.length), 0, m.submitted.map((c) => ({ ref: c.claim_number, ok: c.resubmit_count === 0 })).sort((a, b) => Number(a.ok) - Number(b.ok))) : none('No claims first submitted in the period'));
    return out;
  }

  // ───────────── people ─────────────

  /** Users holding an officer role for the company (directly or company-wide). */
  async officers(companyId: string, role: 'DEBT_OFFICER' | 'CLAIMS_OFFICER'): Promise<string[]> {
    const rows = await this.prisma.roleAssignment.findMany({ where: { role, OR: [{ companyId }, { companyId: null }], user: { active: true } }, select: { userId: true } });
    const assigned = await this.prisma.kpiAssignment.findMany({ where: { companyId, role }, select: { userId: true } });
    return [...new Set([...rows.map((r) => r.userId), ...assigned.map((a) => a.userId)])];
  }

  private async assignments(companyId: string, userId: string, role: string, s: MeasureScope): Promise<Assignment[]> {
    const rows = await this.prisma.kpiAssignment.findMany({
      where: { companyId, userId, role, effectiveFrom: { lte: new Date(s.to) }, AND: [{ OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(s.from) } }] }, ...(s.facilityId ? [{ OR: [{ facilityId: null }, { facilityId: s.facilityId }] }] : [])] },
    });
    return rows.map((r) => ({ payerId: r.payerId, debtorType: r.debtorType, patients: r.patients, effectiveFrom: isoOf(r.effectiveFrom)!, effectiveTo: isoOf(r.effectiveTo) }));
  }
}
