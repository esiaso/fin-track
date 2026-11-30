import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError } from '../common/errors';

const dec = (x: Prisma.Decimal | string | number | null | undefined) => d(x == null ? 0 : x.toString());
const s4 = (x: Decimal) => x.toFixed(4);
const CLAIMED_TYPES = ['SHA', 'PRIVATE_INSURER'];

interface Row {
  payer_id: string;
  code: string;
  name: string;
  type: string;
  invoices: number;
  billed: Prisma.Decimal;
  claimed: Prisma.Decimal;
  adjudicated: Prisma.Decimal;
  approved: Prisma.Decimal;
  rejected: Prisma.Decimal;
  collected: Prisma.Decimal;
  credited: Prisma.Decimal;
  written_off: Prisma.Decimal;
  transferred: Prisma.Decimal;
  open: Prisma.Decimal;
  days_to_submit: number | null;
  days_to_adjudicate: number | null;
  days_to_cash: number | null;
}

/**
 * Claim-to-cash funnel for a cohort: payer receivables on invoices dated in the period, followed through
 * claim submission, adjudication, collection, vote-head allocation and the doctors' share.
 */
@Injectable()
export class ClaimToCashService {
  constructor(private readonly prisma: PrismaService) {}

  async funnel(user: AuthUser, q: { companyId: string; from: string; to: string; payerId?: string; facilityId?: string }) {
    assertScope(user, Permission.AR_READ, q.companyId, q.facilityId);
    if (q.to < q.from) throw new DomainError('VALIDATION', 'The period ends before it starts', 400);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: q.companyId }, select: { baseCurrency: true } });
    const fac = q.facilityId ? Prisma.sql`AND inv.facility_id = ${q.facilityId}::uuid` : Prisma.empty;
    const pay = q.payerId ? Prisma.sql`AND i.payer_id = ${q.payerId}::uuid` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<Row[]>`
      WITH it AS (
        SELECT i.*, inv.invoice_date FROM ar_items i JOIN ar_invoices inv ON inv.id = i.invoice_id
         WHERE i.company_id = ${q.companyId}::uuid AND i.party = 'PAYER' AND i.status <> 'REVERSED' AND i.transferred_from_id IS NULL
           AND i.currency = ${company.baseCurrency} AND inv.invoice_date BETWEEN ${q.from}::date AND ${q.to}::date ${fac} ${pay}
      ), cl AS (
        SELECT l.item_id, SUM(l.claimed_amount) AS claimed,
               SUM(CASE WHEN c.adjudicated_at IS NOT NULL THEN l.claimed_amount ELSE 0 END) AS adjudicated,
               SUM(l.approved_amount) AS approved, SUM(l.rejected_amount) AS rejected,
               MIN(c.first_submitted_date) AS submitted, MIN(c.adjudicated_at) AS adjudicated_at
          FROM ar_claim_lines l JOIN ar_claims c ON c.id = l.claim_id WHERE l.item_id IN (SELECT id FROM it) GROUP BY l.item_id
      ), al AS (
        SELECT a.item_id, SUM(a.amount) AS collected, MIN(r.received_date) AS first_cash
          FROM ar_allocations a JOIN ar_remittances r ON r.id = a.remittance_id
         WHERE a.item_id IN (SELECT id FROM it) AND a.reversed_at IS NULL GROUP BY a.item_id
      )
      SELECT p.id AS payer_id, p.code, p.name, p.type::text AS type,
             COUNT(DISTINCT it.invoice_id)::int AS invoices,
             COALESCE(SUM(it.amount), 0) AS billed,
             COALESCE(SUM(cl.claimed), 0) AS claimed, COALESCE(SUM(cl.adjudicated), 0) AS adjudicated,
             COALESCE(SUM(cl.approved), 0) AS approved, COALESCE(SUM(cl.rejected), 0) AS rejected,
             COALESCE(SUM(al.collected), 0) AS collected,
             COALESCE(SUM(it.amount_credited), 0) AS credited, COALESCE(SUM(it.amount_written_off), 0) AS written_off,
             COALESCE(SUM(it.amount_transferred), 0) AS transferred,
             COALESCE(SUM(GREATEST(0, it.amount - it.amount_settled - it.amount_credited - it.amount_written_off - it.amount_transferred)), 0) AS open,
             AVG(cl.submitted - it.invoice_date)::float8 AS days_to_submit,
             AVG(cl.adjudicated_at - cl.submitted)::float8 AS days_to_adjudicate,
             AVG(al.first_cash - it.invoice_date)::float8 AS days_to_cash
        FROM it JOIN ar_payers p ON p.id = it.payer_id
        LEFT JOIN cl ON cl.item_id = it.id LEFT JOIN al ON al.item_id = it.id
       GROUP BY p.id, p.code, p.name, p.type
       ORDER BY SUM(it.amount) DESC`;

    const [doctor] = await this.prisma.$queryRaw<{ earned: Prisma.Decimal; accrued: Prisma.Decimal }[]>`
      SELECT COALESCE(SUM(ROUND(f.share_pct * f.billed, 4)), 0) AS earned, COALESCE(SUM(f.accrued), 0) AS accrued
        FROM dr_fee_lines f JOIN ar_invoices inv ON inv.id = f.invoice_id
       WHERE f.company_id = ${q.companyId}::uuid AND f.status NOT IN ('UNCONTRACTED', 'REVERSED') AND inv.payer_id IS NOT NULL
         AND inv.invoice_date BETWEEN ${q.from}::date AND ${q.to}::date ${fac}
         ${q.payerId ? Prisma.sql`AND inv.payer_id = ${q.payerId}::uuid` : Prisma.empty}`;
    // Vote-head allocation works on cash by payer, not by invoice: this is cash received in the period that approved runs allocated.
    const [alloc] = await this.prisma.$queryRaw<{ allocated: Prisma.Decimal }[]>`
      SELECT COALESCE(SUM(l.amount), 0) AS allocated FROM bg_allocation_lines l JOIN bg_allocation_runs r ON r.id = l.run_id
       WHERE r.company_id = ${q.companyId}::uuid AND r.status = 'APPROVED' AND l.payer_id IS NOT NULL
         AND r.cutoff::date BETWEEN ${q.from}::date AND ${q.to}::date
         ${q.payerId ? Prisma.sql`AND l.payer_id = ${q.payerId}::uuid` : Prisma.empty}
         ${q.facilityId ? Prisma.sql`AND l.facility_id = ${q.facilityId}::uuid` : Prisma.empty}`;

    const claimable = rows.filter((r) => CLAIMED_TYPES.includes(r.type));
    const direct = rows.filter((r) => !CLAIMED_TYPES.includes(r.type));
    const sum = (rs: Row[], k: keyof Row) => rs.reduce((s, r) => s.plus(dec(r[k] as Prisma.Decimal)), d(0));
    const billed = sum(claimable, 'billed');
    const pct = (x: Decimal, of: Decimal) => (of.gt(0) ? x.div(of).mul(100).toFixed(2) : null);
    const stage = (key: string, label: string, amount: Decimal, note?: string) => ({ key, label, amount: s4(amount), pctOfBilled: pct(amount, billed), note: note ?? null });
    const wavg = (k: 'days_to_submit' | 'days_to_adjudicate' | 'days_to_cash') => {
      const w = claimable.filter((r) => r[k] !== null);
      const tot = w.reduce((s, r) => s + Number(dec(r.billed)), 0);
      return tot > 0 ? Math.round((w.reduce((s, r) => s + (r[k] as number) * Number(dec(r.billed)), 0) / tot) * 10) / 10 : null;
    };
    const claimed = sum(claimable, 'claimed');
    return {
      companyId: q.companyId,
      currency: company.baseCurrency,
      from: q.from,
      to: q.to,
      cohort: 'Payer receivables on invoices dated in the period (SHA and private insurers go through claims)',
      stages: [
        stage('BILLED', 'Billed to claimable payers', billed),
        stage('CLAIMED', 'Claimed (submitted)', claimed),
        stage('ADJUDICATED', 'Adjudicated by the payer', sum(claimable, 'adjudicated')),
        stage('APPROVED', 'Approved', sum(claimable, 'approved')),
        stage('COLLECTED', 'Collected (allocated receipts)', sum(claimable, 'collected')),
      ],
      leakage: {
        notClaimed: s4(Decimal.max(0, billed.minus(claimed))),
        rejected: s4(sum(claimable, 'rejected')),
        credited: s4(sum(claimable, 'credited')),
        writtenOff: s4(sum(claimable, 'written_off')),
        transferredToPatients: s4(sum(claimable, 'transferred')),
        stillOpen: s4(sum(claimable, 'open')),
      },
      cycleDays: { invoiceToSubmission: wavg('days_to_submit'), submissionToAdjudication: wavg('days_to_adjudicate'), invoiceToFirstCash: wavg('days_to_cash') },
      downstream: {
        allocatedToVoteHeads: s4(dec(alloc.allocated)),
        allocatedNote: 'Payer cash allocated to vote heads by approved runs with a cut-off in the period (allocation is by payer, not invoice)',
        doctorShareEarned: s4(dec(doctor.earned)),
        doctorShareAccrued: s4(dec(doctor.accrued)),
      },
      byPayer: rows.map((r) => ({
        payerId: r.payer_id, code: r.code, name: r.name, type: r.type, claimable: CLAIMED_TYPES.includes(r.type), invoices: r.invoices,
        billed: s4(dec(r.billed)), claimed: s4(dec(r.claimed)), approved: s4(dec(r.approved)), rejected: s4(dec(r.rejected)), collected: s4(dec(r.collected)), open: s4(dec(r.open)),
        rejectionRate: pct(dec(r.rejected), dec(r.claimed)), collectionRate: pct(dec(r.collected), dec(r.billed)),
        daysToCash: r.days_to_cash === null ? null : Math.round(r.days_to_cash * 10) / 10,
      })),
      direct: { billed: s4(sum(direct, 'billed')), collected: s4(sum(direct, 'collected')), open: s4(sum(direct, 'open')), note: 'Corporate, government and other direct-billed payers (no claim step)' },
    };
  }
}
