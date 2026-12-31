import { Injectable } from '@nestjs/common';
import { Commitment, CommitmentEntryKind, Prisma } from '@prisma/client';
import { d, Decimal, Permission, poLineCommitment, positionFigures, RequisitionApprovedPayload } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { dec, lockBudgets, resolveExpenseKey, s4 } from './budgets-common';
import { commitmentRate, convertWaitingCommitments, flagCommitmentExceptions } from './commitment-rates';

interface Target {
  amount: Decimal;
  relieved: Decimal;
  released: Decimal;
  receivedNotInvoiced: Decimal;
  status?: Commitment['status'];
}

const POSTED_AP = Prisma.sql`('POSTED', 'PARTIALLY_SETTLED', 'SETTLED')`;
/** Open balance in the document currency, and in the base currency at the booking rate (null while no rate). */
function withBase<T extends Commitment>(c: T) {
  const open = dec(c.amount).minus(dec(c.relieved)).minus(dec(c.released));
  return { ...c, open: s4(open), baseOpen: c.fxRate === null ? null : s4(open.times(dec(c.fxRate))) };
}
const today = () => new Date(new Date().toISOString().slice(0, 10));

/**
 * Budget encumbrances from SupplyTrack. Requisitions create pre-commitments; a PO converts them and commits each
 * line net of recoverable VAT; goods are relieved on GRN and services on invoice posting (A-BUD-01); closing or
 * cancelling a PO releases what is left. Every change is recomputed from source documents and written as signed
 * entries, so event replays, amendments and out-of-order delivery converge on the same figures.
 * Budget overruns are flagged as exceptions; SupplyTrack's approved documents are never blocked here.
 */
@Injectable()
export class CommitmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── PO lines ─────────────

  async refreshPo(tx: Tx, poId: string, trigger: string, actorId: string = SYSTEM_ACTOR_ID) {
    const po = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { lines: true } });
    await lockBudgets(tx, po.companyId);
    const lineIds = po.lines.map((l) => l.id);
    const goods = new Map(
      (
        await tx.$queryRaw<{ po_line_id: string; qty: string }[]>`
        SELECT po_line_id, SUM(qty)::text AS qty FROM (
          SELECT gl.po_line_id, gl.qty_accepted AS qty FROM goods_receipt_lines gl JOIN goods_receipts g ON g.id = gl.receipt_id
           WHERE g.po_id = ${poId}::uuid AND g.kind = 'GOODS'
          UNION ALL
          -- Goods sent back to the supplier are no longer received (A-AP-13).
          SELECT rl.po_line_id, -rl.qty_returned FROM goods_return_lines rl JOIN goods_returns r ON r.id = rl.return_id
           WHERE r.po_id = ${poId}::uuid) x
         GROUP BY po_line_id`
      ).map((r) => [r.po_line_id, d(r.qty)]),
    );
    const invoiced = new Map(
      lineIds.length
        ? (
            await tx.$queryRaw<{ po_line_id: string; net: string }[]>`
        SELECT il.po_line_id, SUM(CASE WHEN i.kind = 'CREDIT_NOTE' THEN -il.net_amount ELSE il.net_amount END)::text AS net
          FROM ap_invoice_lines il JOIN ap_invoices i ON i.id = il.invoice_id
         WHERE il.po_line_id = ANY(${lineIds}::uuid[]) AND i.status IN ${POSTED_AP} GROUP BY il.po_line_id`
          ).map((r) => [r.po_line_id, d(r.net)])
        : [],
    );
    const existing = new Map((await tx.commitment.findMany({ where: { poId } })).map((c) => [c.poLineId!, c]));
    const closed = po.status !== 'APPROVED';
    const touched: string[] = [];
    for (const l of po.lines) {
      const price = dec(l.unitPrice);
      const t = poLineCommitment({
        ordered: dec(l.qtyOrdered).times(price),
        goodsReceived: (goods.get(l.id) ?? d(0)).times(price),
        invoiced: invoiced.get(l.id) ?? d(0),
        manualRelease: dec(existing.get(l.id)?.manualRelease),
        closed,
      });
      let c = existing.get(l.id);
      existing.delete(l.id);
      if (!c) {
        const vh = await resolveExpenseKey(tx, po.companyId, l.expenseKey, po.facilityId);
        c = await tx.commitment.create({
          data: {
            companyId: po.companyId,
            facilityId: po.facilityId,
            voteHeadId: vh.voteHeadId,
            accountId: vh.accountId,
            expenseKey: l.expenseKey,
            source: 'PO_LINE',
            sourceRef: l.id,
            documentNo: `${po.poNumber}/${l.lineRef}`,
            requisitionRef: po.requisitionRef,
            poId,
            poLineId: l.id,
            description: l.description,
            currency: po.currency,
            commitDate: po.orderDate,
            ...(await commitmentRate(tx, po.companyId, po.currency, po.orderDate)),
            amount: 0,
          },
        });
      } else if (c.expenseKey !== l.expenseKey || !c.voteHeadId) {
        const vh = await resolveExpenseKey(tx, po.companyId, l.expenseKey, po.facilityId);
        c = await tx.commitment.update({ where: { id: c.id }, data: { expenseKey: l.expenseKey, accountId: vh.accountId, voteHeadId: vh.voteHeadId, description: l.description } });
      }
      if (await this.apply(tx, c, { ...t, status: t.open.isZero() && (closed || t.amount.gt(0)) ? 'CLOSED' : 'OPEN' }, trigger, actorId)) touched.push(c.id);
    }
    // Lines removed by an amendment (only possible without activity): commitment falls to zero.
    for (const gone of existing.values()) {
      if (await this.apply(tx, gone, { amount: d(0), relieved: d(0), released: d(0), receivedNotInvoiced: d(0), status: 'CANCELLED' }, trigger, actorId)) touched.push(gone.id);
    }
    if (po.requisitionRef) await this.convertRequisition(tx, po.companyId, po.requisitionRef, po.poNumber, actorId);
    await this.flagExceptions(tx, po.companyId, touched);
  }

  // ───────────── Requisitions ─────────────

  async upsertRequisition(tx: Tx, companyId: string, facilityId: string, sourceId: string, p: RequisitionApprovedPayload) {
    await lockBudgets(tx, companyId);
    const existing = new Map((await tx.commitment.findMany({ where: { companyId, source: 'REQUISITION', sourceRef: { startsWith: `${sourceId}:` } } })).map((c) => [c.sourceRef, c]));
    const touched: string[] = [];
    const ids: string[] = [];
    for (const l of p.lines) {
      const ref = `${sourceId}:${l.line_ref}`;
      let c = existing.get(ref);
      existing.delete(ref);
      const vh = await resolveExpenseKey(tx, companyId, l.expense_key, facilityId);
      if (!c) {
        c = await tx.commitment.create({
          data: {
            companyId,
            facilityId,
            voteHeadId: vh.voteHeadId,
            accountId: vh.accountId,
            expenseKey: l.expense_key,
            source: 'REQUISITION',
            sourceRef: ref,
            documentNo: `${p.requisition_number}/${l.line_ref}`,
            requisitionRef: p.requisition_number,
            description: l.description,
            currency: p.currency,
            commitDate: new Date(p.request_date),
            ...(await commitmentRate(tx, companyId, p.currency, new Date(p.request_date))),
            amount: 0,
          },
        });
      } else if (c.status === 'CONVERTED') {
        ids.push(c.id);
        continue; // already turned into a PO; later requisition edits do not re-encumber
      } else {
        c = await tx.commitment.update({ where: { id: c.id }, data: { description: l.description, expenseKey: l.expense_key, accountId: vh.accountId, voteHeadId: vh.voteHeadId } });
      }
      ids.push(c.id);
      const amount = d(l.amount);
      const cancelled = p.status === 'CANCELLED';
      const released = cancelled ? amount : Decimal.min(dec(c.manualRelease), amount);
      if (await this.apply(tx, c, { amount, relieved: d(0), released, receivedNotInvoiced: d(0), status: cancelled ? 'CANCELLED' : amount.minus(released).isZero() ? 'CLOSED' : 'OPEN' }, 'REQUISITION', SYSTEM_ACTOR_ID)) touched.push(c.id);
    }
    for (const gone of existing.values()) {
      if (gone.status === 'CONVERTED') continue;
      if (await this.apply(tx, gone, { amount: dec(gone.amount), relieved: d(0), released: dec(gone.amount), receivedNotInvoiced: d(0), status: 'CANCELLED' }, 'REQUISITION', SYSTEM_ACTOR_ID)) touched.push(gone.id);
    }
    // A PO that already references this requisition converts it at once (events may arrive out of order).
    const po = await tx.purchaseOrder.findFirst({ where: { companyId, requisitionRef: p.requisition_number } });
    if (po) await this.convertRequisition(tx, companyId, p.requisition_number, po.poNumber, SYSTEM_ACTOR_ID);
    await this.flagExceptions(tx, companyId, touched);
    return ids;
  }

  /** The PO now carries the encumbrance: release the requisition's open pre-commitment. */
  private async convertRequisition(tx: Tx, companyId: string, requisitionRef: string, poNumber: string, actorId: string) {
    const open = await tx.commitment.findMany({ where: { companyId, source: 'REQUISITION', requisitionRef, status: 'OPEN' } });
    for (const c of open) {
      const left = dec(c.amount).minus(dec(c.relieved)).minus(dec(c.released));
      await tx.commitment.update({ where: { id: c.id }, data: { released: s4(dec(c.released).plus(left)), status: 'CONVERTED', exception: null } });
      if (!left.isZero()) await tx.commitmentEntry.create({ data: { commitmentId: c.id, kind: 'CONVERT', amount: s4(left.neg()), trigger: `PO ${poNumber}`, actorId, entryDate: today() } });
    }
  }

  // ───────────── shared mechanics ─────────────

  /** Move a commitment to its target figures, writing one signed entry per changed component. Returns true if changed. */
  private async apply(tx: Tx, c: Commitment, t: Target, trigger: string, actorId: string, reason?: string) {
    const dAmount = t.amount.minus(dec(c.amount));
    const dRelieved = t.relieved.minus(dec(c.relieved));
    const dReleased = t.released.minus(dec(c.released));
    const entries: { kind: CommitmentEntryKind; amount: Decimal }[] = [];
    if (!dAmount.isZero()) entries.push({ kind: dec(c.amount).isZero() && !(await tx.commitmentEntry.count({ where: { commitmentId: c.id } })) ? 'COMMIT' : 'AMEND', amount: dAmount });
    if (!dRelieved.isZero()) entries.push({ kind: 'RELIEVE', amount: dRelieved.neg() });
    if (!dReleased.isZero()) entries.push({ kind: 'RELEASE', amount: dReleased.neg() });
    const rniChanged = !t.receivedNotInvoiced.eq(dec(c.receivedNotInvoiced));
    const statusChanged = !!t.status && t.status !== c.status;
    if (!entries.length && !rniChanged && !statusChanged) return false;
    await tx.commitment.update({
      where: { id: c.id },
      data: { amount: s4(t.amount), relieved: s4(t.relieved), released: s4(t.released), receivedNotInvoiced: s4(t.receivedNotInvoiced), ...(t.status ? { status: t.status } : {}) },
    });
    if (entries.length) {
      await tx.commitmentEntry.createMany({ data: entries.map((e) => ({ commitmentId: c.id, kind: e.kind, amount: s4(e.amount), trigger, reason, actorId, entryDate: today() })) });
    }
    return entries.some((e) => e.kind === 'COMMIT' || (e.kind === 'AMEND' && e.amount.gt(0)));
  }

  /** See flagCommitmentExceptions (commitment-rates.ts). */
  async flagExceptions(tx: Tx, companyId: string, ids: string[]) {
    await flagCommitmentExceptions(tx, this.audit, companyId, ids);
  }

  /** After a vote-head mapping changes: re-resolve unmapped commitments of the company. */
  async reresolve(tx: Tx, companyId: string) {
    const rows = await tx.commitment.findMany({ where: { companyId, voteHeadId: null, status: 'OPEN' } });
    for (const c of rows) {
      const vh = await resolveExpenseKey(tx, companyId, c.expenseKey, c.facilityId);
      if (vh.voteHeadId) await tx.commitment.update({ where: { id: c.id }, data: { voteHeadId: vh.voteHeadId, accountId: vh.accountId } });
    }
    await this.flagExceptions(tx, companyId, rows.map((r) => r.id));
  }

  // ───────────── user actions ─────────────

  /**
   * Recompute every PO of the company (go-live backfill, or after vote-head mapping changes). Idempotent: POs whose
   * figures are unchanged write nothing.
   */
  async rebuild(user: AuthUser, companyId: string) {
    assertScope(user, Permission.BUDGET_MANAGE, companyId);
    const pos = await this.prisma.purchaseOrder.findMany({ where: { companyId }, select: { id: true }, orderBy: { orderDate: 'asc' } });
    for (const po of pos) await this.prisma.tx((tx) => this.refreshPo(tx, po.id, 'Rebuild', user.id));
    await this.prisma.tx(async (tx) => {
      await this.reresolve(tx, companyId);
      await lockBudgets(tx, companyId);
      await this.flagExceptions(tx, companyId, await convertWaitingCommitments(tx, companyId));
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_COMMITMENTS_REBUILT', entityType: 'company', entityId: companyId, companyId, data: { purchaseOrders: pos.length } });
    });
    return { purchaseOrders: pos.length };
  }

  /** One page of commitments, with the count and open amount of everything the filter matches. */
  async list(user: AuthUser, q: { companyId: string; voteHeadId?: string; status?: string; source?: string; exceptions?: boolean; take: number; skip: number }) {
    assertScope(user, Permission.BUDGET_READ, q.companyId);
    const where: Prisma.CommitmentWhereInput = {
      companyId: q.companyId,
      ...(q.voteHeadId ? { voteHeadId: q.voteHeadId === 'UNASSIGNED' ? null : q.voteHeadId } : {}),
      ...(q.status ? { status: q.status as Commitment['status'] } : {}),
      ...(q.source ? { source: q.source as Commitment['source'] } : {}),
      ...(q.exceptions ? { exception: { not: null }, status: 'OPEN' } : {}),
    };
    const [rows, total, byRate, unconverted] = await Promise.all([
      this.prisma.commitment.findMany({
        where,
        orderBy: [{ commitDate: 'desc' }, { documentNo: 'asc' }, { id: 'asc' }],
        include: { voteHead: { select: { code: true, name: true } } },
        take: q.take,
        skip: q.skip,
      }),
      this.prisma.commitment.count({ where }),
      this.prisma.commitment.groupBy({ by: ['fxRate'], where: { AND: [where, { fxRate: { not: null } }] }, _sum: { amount: true, relieved: true, released: true } }),
      this.prisma.commitment.findMany({ where: { AND: [where, { fxRate: null }] }, select: { amount: true, relieved: true, released: true } }),
    ]);
    const open = (c: { amount: Prisma.Decimal | null; relieved: Prisma.Decimal | null; released: Prisma.Decimal | null }) => dec(c.amount).minus(dec(c.relieved)).minus(dec(c.released));
    return {
      items: rows.map((c) => withBase(c)),
      total,
      // In base currency at each commitment's booking rate; foreign ones still waiting for an approved rate are counted apart.
      openBase: s4(byRate.reduce((a, g) => a.plus(open(g._sum).times(dec(g.fxRate))), d(0))),
      waitingForRate: unconverted.filter((c) => !open(c).isZero()).length,
    };
  }

  async get(user: AuthUser, id: string) {
    const c = await this.prisma.commitment.findUnique({ where: { id }, include: { entries: { orderBy: { createdAt: 'asc' } }, voteHead: { select: { code: true, name: true } } } });
    if (!c) throw NotFound('Commitment', id);
    assertScope(user, Permission.BUDGET_READ, c.companyId);
    return withBase(c);
  }

  /** Release part or all of an open commitment that will not be spent (e.g. PO short-closed in practice). */
  async release(user: AuthUser, id: string, amount: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const c0 = await tx.commitment.findUnique({ where: { id } });
      if (!c0) throw NotFound('Commitment', id);
      assertScope(user, Permission.BUDGET_MANAGE, c0.companyId, c0.facilityId);
      await lockBudgets(tx, c0.companyId);
      const c = await tx.commitment.findUniqueOrThrow({ where: { id } });
      if (c.status !== 'OPEN') throw new DomainError('INVALID_STATUS', `Commitment is ${c.status}`, 409);
      const open = dec(c.amount).minus(dec(c.relieved)).minus(dec(c.released));
      const amt = d(amount);
      if (amt.lte(0) || amt.gt(open)) throw new DomainError('INVALID_AMOUNT', `Release must be between 0 and the open ${s4(open)}`, 422);
      await tx.commitment.update({ where: { id }, data: { manualRelease: s4(dec(c.manualRelease).plus(amt)) } });
      if (c.source === 'PO_LINE') await this.refreshPo(tx, c.poId!, `Manual release: ${reason}`, user.id);
      else {
        const fresh = await tx.commitment.findUniqueOrThrow({ where: { id } });
        const released = dec(fresh.released).plus(amt);
        await this.apply(tx, fresh, { amount: dec(fresh.amount), relieved: d(0), released, receivedNotInvoiced: d(0), status: dec(fresh.amount).minus(released).isZero() ? 'CLOSED' : 'OPEN' }, 'Manual release', user.id, reason);
      }
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_COMMITMENT_RELEASED', entityType: 'bg_commitment', entityId: id, companyId: c.companyId, data: { amount: s4(amt), reason } });
      return tx.commitment.findUniqueOrThrow({ where: { id }, include: { entries: { orderBy: { createdAt: 'asc' } } } });
    });
  }

  /** A checker acknowledges a budget exception (the overrun stays visible in reports). */
  async acknowledge(user: AuthUser, id: string, note: string) {
    return this.prisma.tx(async (tx) => {
      const c = await tx.commitment.findUnique({ where: { id } });
      if (!c) throw NotFound('Commitment', id);
      assertScope(user, Permission.BUDGET_APPROVE, c.companyId);
      if (!c.exception) throw new DomainError('NO_EXCEPTION', 'Commitment has no open exception', 409);
      const out = await tx.commitment.update({ where: { id }, data: { exceptionAckBy: user.id, exceptionAckAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'BUDGET_EXCEPTION_ACKNOWLEDGED', entityType: 'bg_commitment', entityId: id, companyId: c.companyId, data: { exception: c.exception, note } });
      return out;
    });
  }
}
