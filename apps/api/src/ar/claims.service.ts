import { Injectable } from '@nestjs/common';
import { Claim, ClaimLine, ClaimStatus, InboxEvent, Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { ClaimAdjudicatedPayload, ClaimStatusChangedPayload, ClaimSubmittedPayload, d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { dec, itemOpen, lockItems, s4, sumDec } from './ar-common';
import { ReceivablesService } from './receivables.service';

/** Allowed claim transitions. Claim status is the payer's view; settlement is tracked separately on the items. */
const TRANSITIONS: Record<ClaimStatus, ClaimStatus[]> = {
  SUBMITTED: ['ACKNOWLEDGED', 'QUERIED', 'RESUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CLOSED'],
  ACKNOWLEDGED: ['QUERIED', 'RESUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CLOSED'],
  QUERIED: ['RESUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CLOSED'],
  RESUBMITTED: ['ACKNOWLEDGED', 'QUERIED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CLOSED'],
  APPROVED: ['CLOSED'],
  PARTIALLY_APPROVED: ['RESUBMITTED', 'QUERIED', 'CLOSED'],
  REJECTED: ['RESUBMITTED', 'QUERIED', 'CLOSED'],
  CLOSED: [],
};

type Facility = { id: string; companyId: string };
export type LineDecision = { approved: Decimal; rejected: Decimal; reason?: string | null; category?: string | null };

export const canTransition = (from: ClaimStatus, to: ClaimStatus) => TRANSITIONS[from].includes(to);

/** Claim status from its lines: any line still pending, or a mix, is partially approved. */
export function claimStatusFor(lines: { status: string; approvedAmount: Prisma.Decimal | string }[]): ClaimStatus {
  const approved = sumDec(lines, (l) => d(l.approvedAmount.toString()));
  if (lines.some((l) => l.status === 'PENDING')) return 'PARTIALLY_APPROVED';
  if (approved.isZero()) return 'REJECTED';
  return lines.every((l) => l.status === 'APPROVED') ? 'APPROVED' : 'PARTIALLY_APPROVED';
}

/**
 * Claims mirror the payer workflow driven from CliniTrack (submission, acknowledgement, queries, adjudication,
 * resubmission). They never post to the ledger: adjudication says what the payer agrees to pay, and only
 * remittances settle. A payer item may be on only one live claim at a time (prevents double claiming).
 */
@Injectable()
export class ClaimsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ar: ReceivablesService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  private assertTransition(claim: Claim, to: ClaimStatus) {
    if (!TRANSITIONS[claim.status].includes(to)) throw new NonRetryableError(`Claim ${claim.claimNumber}: ${claim.status} -> ${to} is not allowed`);
  }

  async ingestSubmitted(tx: Tx, ev: InboxEvent, f: Facility, p: ClaimSubmittedPayload): Promise<HandlerResult> {
    const payer = await tx.payer.findUnique({ where: { companyId_code: { companyId: f.companyId, code: p.payer_code } } });
    if (!payer) throw new Error(`Payer ${p.payer_code} is not configured in FinTrack`);
    const inv = await this.ar.currentInvoice(tx, f.companyId, p.invoice_number);
    if (!inv) throw new Error(`Invoice ${p.invoice_number} not yet received; will retry`);
    if (inv.payerId !== payer.id) throw new NonRetryableError(`Invoice ${p.invoice_number} is not billed to payer ${p.payer_code}`);

    const lines = await tx.arInvoiceLine.findMany({ where: { invoiceId: inv.id } });
    const lineByRef = new Map(lines.map((l) => [l.sourceLineId, l]));
    const items = await tx.arItem.findMany({ where: { invoiceId: inv.id, party: 'PAYER', payerId: payer.id, transferredFromId: null, status: { not: 'REVERSED' } } });
    await lockItems(tx, items.map((i) => i.id));
    const fresh = new Map((await tx.arItem.findMany({ where: { id: { in: items.map((i) => i.id) } } })).map((i) => [i.lineId, i]));

    let claim = await tx.claim.findUnique({ where: { companyId_claimNumber: { companyId: f.companyId, claimNumber: p.claim_number } }, include: { lines: true } });
    if (claim && claim.invoiceId !== inv.id) throw new NonRetryableError(`Claim ${p.claim_number} belongs to another invoice`);
    if (claim) this.assertTransition(claim, 'RESUBMITTED');

    const planned: { itemId: string; amount: Decimal }[] = [];
    for (const l of p.lines) {
      const line = lineByRef.get(l.line_id);
      const item = line && fresh.get(line.id);
      if (!item) throw new NonRetryableError(`Invoice ${p.invoice_number} has no payer share on line ${l.line_id}`);
      const claimable = dec(item.amount).minus(dec(item.amountCredited)).minus(dec(item.amountWrittenOff)).minus(dec(item.amountTransferred));
      if (d(l.amount).gt(claimable)) throw new NonRetryableError(`Line ${l.line_id}: claimed ${l.amount} exceeds the payer share ${claimable.toFixed(2)}`);
      const other = await tx.claimLine.findFirst({ where: { itemId: item.id, claim: { status: { not: 'CLOSED' }, id: claim ? { not: claim.id } : undefined } }, include: { claim: true } });
      if (other) throw new NonRetryableError(`Line ${l.line_id} is already on live claim ${other.claim.claimNumber} (double claiming blocked)`);
      planned.push({ itemId: item.id, amount: d(l.amount) });
    }
    const claimed = sumDec(planned, (x) => x.amount);
    // KPI attribution: the submitting officer, matched by work e-mail to a FinTrack user (kept as given if unmatched).
    const ref = p.submitted_by?.trim().toLowerCase() ?? null;
    // KPI 2.1: discharge and the first clean-claim dispatch (a resubmission keeps the first dispatch time).
    const times = { dischargeAt: p.discharge_at ? new Date(p.discharge_at) : null, dispatchedAt: p.dispatched_at ? new Date(p.dispatched_at) : null };
    if (times.dischargeAt && times.dispatchedAt && times.dispatchedAt < times.dischargeAt) throw new NonRetryableError(`Claim ${p.claim_number}: dispatched_at is before discharge_at`);
    const officer = ref ? await tx.user.findFirst({ where: { email: { equals: ref, mode: 'insensitive' } }, select: { id: true } }) : null;

    if (!claim) {
      claim = await tx.claim.create({
        data: { companyId: f.companyId, payerId: payer.id, invoiceId: inv.id, claimNumber: p.claim_number, status: 'SUBMITTED', submittedDate: new Date(p.submitted_date), firstSubmittedDate: new Date(p.submitted_date), submittedBy: officer?.id ?? null, submittedByRef: ref, lineCount: planned.length, ...times, claimedAmount: s4(claimed), sourceVersion: ev.sourceVersion, lines: { create: planned.map((x) => ({ itemId: x.itemId, claimedAmount: s4(x.amount) })) } },
        include: { lines: true },
      });
    } else {
      // Resubmission replaces the claimed lines; earlier decisions are cleared and the payer adjudicates again.
      await tx.claimLine.deleteMany({ where: { claimId: claim.id, itemId: { notIn: planned.map((x) => x.itemId) } } });
      for (const x of planned) {
        await tx.claimLine.upsert({
          where: { claimId_itemId: { claimId: claim.id, itemId: x.itemId } },
          update: { claimedAmount: s4(x.amount), approvedAmount: '0', rejectedAmount: '0', status: 'PENDING', reasonCode: null, rejectionCategory: null },
          create: { claimId: claim.id, itemId: x.itemId, claimedAmount: s4(x.amount) },
        });
      }
      claim = await tx.claim.update({ where: { id: claim.id }, data: {
          status: 'RESUBMITTED', submittedDate: new Date(p.submitted_date), claimedAmount: s4(claimed), approvedAmount: '0', rejectedAmount: '0', adjudicatedAt: null, sourceVersion: ev.sourceVersion,
          resubmitCount: { increment: 1 }, lineCount: planned.length,
          dischargeAt: claim.dischargeAt ?? times.dischargeAt, dispatchedAt: claim.dispatchedAt ?? times.dispatchedAt,
          // Resubmitting a rejected claim deals with the rejection (for the rejection-resolution KPI).
          rejectionResolvedAt: claim.rejectedAt && !claim.rejectionResolvedAt ? new Date(p.submitted_date) : undefined,
        }, include: { lines: true } });
    }
    await this.audit.record(tx, { action: `AR_CLAIM_${claim.status}`, entityType: 'claim', entityId: claim.id, companyId: f.companyId, data: { claimNumber: p.claim_number, claimed: s4(claimed), version: ev.sourceVersion } });
    return { traces: [{ targetType: 'CLAIM', targetId: claim.id }] };
  }

  async ingestStatusChanged(tx: Tx, ev: InboxEvent, f: Facility, p: ClaimStatusChangedPayload): Promise<HandlerResult> {
    const claim = await tx.claim.findUnique({ where: { companyId_claimNumber: { companyId: f.companyId, claimNumber: p.claim_number } } });
    if (!claim) throw new Error(`Claim ${p.claim_number} not yet received; will retry`);
    this.assertTransition(claim, p.status);
    const updated = await tx.claim.update({ where: { id: claim.id }, data: {
        status: p.status, lastNote: p.note ?? claim.lastNote, payerReference: p.payer_reference ?? claim.payerReference, sourceVersion: ev.sourceVersion,
        queryCount: p.status === 'QUERIED' ? { increment: 1 } : undefined,
        rejectionResolvedAt: p.status === 'CLOSED' && claim.rejectedAt && !claim.rejectionResolvedAt ? new Date(ev.occurredAt.toISOString().slice(0, 10)) : undefined,
      } });
    await this.audit.record(tx, { action: `AR_CLAIM_${p.status}`, entityType: 'claim', entityId: claim.id, companyId: f.companyId, data: { from: claim.status, note: p.note } });
    return { traces: [{ targetType: 'CLAIM', targetId: updated.id }] };
  }

  async ingestAdjudicated(tx: Tx, ev: InboxEvent, f: Facility, p: ClaimAdjudicatedPayload): Promise<HandlerResult> {
    const claim = await tx.claim.findUnique({ where: { companyId_claimNumber: { companyId: f.companyId, claimNumber: p.claim_number } }, include: { lines: { include: { item: { include: { line: true } } } } } });
    if (!claim) throw new Error(`Claim ${p.claim_number} not yet received; will retry`);
    const byRef = new Map(claim.lines.map((l) => [l.item.line.sourceLineId, l]));
    const decided = new Map<string, LineDecision>();
    for (const l of p.lines) {
      const cl = byRef.get(l.line_id);
      if (!cl) throw new NonRetryableError(`Claim ${p.claim_number} has no line ${l.line_id}`);
      decided.set(cl.id, { approved: d(l.approved_amount), rejected: d(l.rejected_amount), reason: l.reason_code, category: l.rejection_category });
    }
    const updated = await this.decide(tx, claim, decided, { date: p.adjudicated_date, payerReference: p.payer_reference, sourceVersion: ev.sourceVersion, correlationId: ev.correlationId });
    return { traces: [{ targetType: 'CLAIM', targetId: updated.id }] };
  }

  /**
   * Record the payer's decision on some or all claim lines and re-derive the claim's status and totals. Lines not in
   * `decided` keep their earlier decision (or stay pending). Throws NonRetryableError when amounts exceed what was
   * claimed or the claim cannot move to the resulting status.
   */
  async decide(tx: Tx, claim: Claim & { lines: ClaimLine[] }, decided: Map<string, LineDecision>, meta: { date: string; payerReference?: string | null; sourceVersion?: number; correlationId?: string; actorId?: string; source?: string }) {
    for (const cl of claim.lines) {
      const x = decided.get(cl.id);
      if (!x) continue;
      const claimedAmt = dec(cl.claimedAmount);
      if (x.approved.plus(x.rejected).gt(claimedAmt)) throw new NonRetryableError(`Claim ${claim.claimNumber}: approved + rejected exceeds claimed ${claimedAmt.toFixed(2)} on a line`);
      const status = x.approved.gte(claimedAmt) ? 'APPROVED' : x.approved.isZero() ? 'REJECTED' : 'PARTIALLY_APPROVED';
      await tx.claimLine.update({ where: { id: cl.id }, data: { approvedAmount: s4(x.approved), rejectedAmount: s4(x.rejected), status, reasonCode: x.reason ?? null, rejectionCategory: x.rejected.gt(0) ? x.category ?? null : null } });
    }
    const lines = await tx.claimLine.findMany({ where: { claimId: claim.id } });
    const approved = sumDec(lines, (l) => dec(l.approvedAmount));
    const rejected = sumDec(lines, (l) => dec(l.rejectedAmount));
    const status = claimStatusFor(lines);
    this.assertTransition(claim, status);
    const updated = await tx.claim.update({ where: { id: claim.id }, data: {
        status, approvedAmount: s4(approved), rejectedAmount: s4(rejected), adjudicatedAt: new Date(meta.date), payerReference: meta.payerReference ?? claim.payerReference, sourceVersion: meta.sourceVersion,
        // A new rejection (first, or after a resubmission) restarts the rejection-resolution clock.
        ...(rejected.gt(0) && (!claim.rejectedAt || claim.rejectionResolvedAt) ? { rejectedAt: new Date(meta.date), rejectionResolvedAt: null } : {}),
      } });
    await this.audit.record(tx, { actorId: meta.actorId, action: 'AR_CLAIM_ADJUDICATED', entityType: 'claim', entityId: claim.id, companyId: claim.companyId, data: { status, approved: s4(approved), rejected: s4(rejected), source: meta.source } });
    await this.outbox.add(tx, { aggregateType: 'claim', aggregateId: claim.id, eventType: 'fintrack.claim.adjudicated', payload: { claimId: claim.id, claimNumber: claim.claimNumber, status, approved: s4(approved), rejected: s4(rejected) }, correlationId: meta.correlationId ?? randomUUID() });
    return updated;
  }

  /** A status change without amounts (acknowledged, queried, closed) from a payer file. */
  async changeStatus(tx: Tx, claim: Claim, to: ClaimStatus, meta: { date: string; note?: string | null; payerReference?: string | null; actorId: string; source: string }) {
    this.assertTransition(claim, to);
    const updated = await tx.claim.update({ where: { id: claim.id }, data: {
        status: to, lastNote: meta.note ?? claim.lastNote, payerReference: meta.payerReference ?? claim.payerReference,
        queryCount: to === 'QUERIED' ? { increment: 1 } : undefined,
        rejectionResolvedAt: to === 'CLOSED' && claim.rejectedAt && !claim.rejectionResolvedAt ? new Date(meta.date) : undefined,
      } });
    await this.audit.record(tx, { actorId: meta.actorId, action: `AR_CLAIM_${to}`, entityType: 'claim', entityId: claim.id, companyId: claim.companyId, data: { from: claim.status, note: meta.note, source: meta.source } });
    return updated;
  }

  // ───────────── queries ─────────────

  /** Settlement view of a claim, computed from its items (claim status and settlement status are independent). */
  private settlement(lines: { claimedAmount: Prisma.Decimal; approvedAmount: Prisma.Decimal; item: Parameters<typeof itemOpen>[0] & { amountSettled: Prisma.Decimal } }[]) {
    const settled = sumDec(lines, (l) => dec(l.item.amountSettled));
    const open = sumDec(lines, (l) => itemOpen(l.item));
    const status = open.lte(0) ? 'SETTLED' : settled.gt(0) ? 'PARTIALLY_SETTLED' : 'UNSETTLED';
    return { settled: s4(settled), open: s4(open), settlementStatus: status };
  }

  async list(user: AuthUser, q: { companyId: string; status?: string; payerId?: string; take: number; skip: number }) {
    assertScope(user, Permission.AR_READ, q.companyId);
    const where: Prisma.ClaimWhereInput = { companyId: q.companyId, status: q.status as ClaimStatus | undefined, payerId: q.payerId };
    const [rows, total] = await Promise.all([
      this.prisma.claim.findMany({
        where,
        include: { payer: { select: { code: true, name: true } }, invoice: { select: { id: true, invoiceNumber: true, invoiceDate: true } }, lines: { include: { item: true } } },
        orderBy: [{ submittedDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: q.take,
        skip: q.skip,
      }),
      this.prisma.claim.count({ where }),
    ]);
    return { items: rows.map(({ lines, ...c }) => ({ ...c, lineCount: lines.length, ...this.settlement(lines) })), total };
  }

  async get(user: AuthUser, id: string) {
    const c = await this.prisma.claim.findUnique({ where: { id }, include: { payer: true, invoice: true, lines: { include: { item: { include: { line: true } } } } } });
    if (!c) throw NotFound('Claim', id);
    assertScope(user, Permission.AR_READ, c.companyId, c.invoice.facilityId);
    return { ...c, ...this.settlement(c.lines), lines: c.lines.map((l) => ({ ...l, open: s4(itemOpen(l.item)) })) };
  }
}
