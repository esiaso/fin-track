import { Injectable } from '@nestjs/common';
import { InboxEvent, Prisma } from '@prisma/client';
import { d, Decimal, Permission, PurchaseReturnPayload } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CommitmentsService } from '../budgets/commitments.service';
import { DomainError, NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { EventHandler, HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { dec, lockInvoices, s4 } from './ap-common';

/**
 * Purchase returns (Increment 17, A-AP-13). SupplyTrack tells FinTrack when goods go back to the supplier.
 *  - The received quantity on the PO line drops, so budget received-not-invoiced and 3-way matching see the return.
 *  - If the returned goods were already invoiced, the supplier owes a credit: the open invoices for those PO lines are
 *    put ON_HOLD so they are not paid in full, until the supplier's credit note against that PO posts (CREDITED) or an
 *    approver closes the return without one (CLOSED, for example when the supplier replaced the goods).
 */
@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly commitments: CommitmentsService,
  ) {}

  async ingest(tx: Tx, ev: InboxEvent, companyId: string, p: PurchaseReturnPayload): Promise<HandlerResult> {
    const prior = await tx.goodsReturn.findUnique({ where: { companyId_sourceId: { companyId, sourceId: ev.sourceEntityId } } });
    if (prior) throw new NonRetryableError(`Return ${prior.returnNumber} is already recorded; corrections must come as a new return or a goods receipt`);
    const po = await tx.purchaseOrder.findUnique({ where: { companyId_poNumber: { companyId, poNumber: p.po_number } } });
    if (!po) throw new Error(`PO ${p.po_number} not yet received; will retry`);
    await tx.$queryRaw`SELECT id FROM purchase_order_lines WHERE po_id = ${po.id}::uuid ORDER BY id FOR UPDATE`;
    const poLines = await tx.purchaseOrderLine.findMany({ where: { poId: po.id } });
    const byRef = new Map(poLines.map((l) => [l.lineRef, l]));

    let creditExpected = d(0);
    const lines: { poLineId: string; qtyReturned: string; qtyInvoiced: string }[] = [];
    const invoicedLineIds: string[] = [];
    for (const l of p.lines) {
      const pol = byRef.get(l.po_line_ref);
      if (!pol) throw new NonRetryableError(`Return references unknown PO line ${l.po_line_ref}`);
      const qty = d(l.qty_returned);
      const received = dec(pol.qtyReceived);
      if (qty.gt(received)) throw new NonRetryableError(`PO line ${l.po_line_ref}: returning ${qty.toFixed(4)} but only ${received.toFixed(4)} received`);
      // Goods received but not yet invoiced go back first; only the rest was invoiced and needs a credit.
      const notInvoiced = Decimal.max(received.minus(dec(pol.qtyInvoiced)), 0);
      const invoicedPart = Decimal.max(qty.minus(notInvoiced), 0);
      if (invoicedPart.gt(0)) {
        creditExpected = creditExpected.plus(invoicedPart.mul(dec(pol.unitPrice)).mul(d(1).plus(dec(pol.taxRate))));
        invoicedLineIds.push(pol.id);
      }
      lines.push({ poLineId: pol.id, qtyReturned: s4(qty), qtyInvoiced: s4(invoicedPart) });
      await tx.purchaseOrderLine.update({ where: { id: pol.id }, data: { qtyReceived: { decrement: s4(qty) } } });
    }

    const awaiting = creditExpected.gt(0);
    let held: string[] = [];
    if (awaiting) {
      const candidates = await tx.apInvoice.findMany({
        where: { poId: po.id, kind: 'INVOICE', status: { in: ['VALIDATED', 'POSTED', 'PARTIALLY_SETTLED'] }, lines: { some: { poLineId: { in: invoicedLineIds } } } },
        select: { id: true },
      });
      await lockInvoices(tx, candidates.map((c) => c.id));
      const open = await tx.apInvoice.findMany({ where: { id: { in: candidates.map((c) => c.id) }, controlState: 'NONE' } });
      held = open.map((i) => i.id);
      if (held.length) await tx.apInvoice.updateMany({ where: { id: { in: held } }, data: { controlState: 'ON_HOLD' } });
    }
    const ret = await tx.goodsReturn.create({
      data: {
        companyId,
        poId: po.id,
        returnNumber: p.return_number,
        sourceId: ev.sourceEntityId,
        returnDate: new Date(p.return_date),
        reason: p.reason ?? null,
        status: awaiting ? 'AWAITING_CREDIT' : 'NOT_INVOICED',
        creditExpected: s4(creditExpected),
        heldInvoiceIds: held,
        lines: { create: lines },
      },
    });
    for (const id of held) {
      await this.audit.record(tx, { action: 'AP_CONTROL_ON_HOLD', entityType: 'ap_invoice', entityId: id, companyId, data: { from: 'NONE', reason: `Goods returned on ${p.return_number}: awaiting the supplier's credit note` } });
    }
    await this.audit.record(tx, { action: 'AP_GOODS_RETURNED', entityType: 'goods_return', entityId: ret.id, companyId, data: { returnNumber: p.return_number, poNumber: p.po_number, creditExpected: s4(creditExpected), held } });
    await this.commitments.refreshPo(tx, po.id, `Return ${p.return_number}`);
    return { traces: [{ targetType: 'GOODS_RETURN', targetId: ret.id }] };
  }

  /**
   * A supplier credit note on this PO has posted: returns awaiting a credit become CREDITED, the invoiced quantity they
   * covered is released (so replacement goods can be invoiced again) and the holds they placed are lifted.
   */
  async onCreditNotePosted(tx: Tx, poId: string, creditNoteId: string, creditTotal: Decimal, actorId: string) {
    const waiting = await tx.goodsReturn.findMany({ where: { poId, status: 'AWAITING_CREDIT' }, include: { lines: true }, orderBy: { createdAt: 'asc' } });
    if (!waiting.length) return;
    await tx.$queryRaw`SELECT id FROM purchase_order_lines WHERE po_id = ${poId}::uuid ORDER BY id FOR UPDATE`;
    const expected = waiting.reduce((a, r) => a.plus(dec(r.creditExpected)), d(0));
    for (const r of waiting) {
      for (const l of r.lines) {
        if (dec(l.qtyInvoiced).gt(0)) await tx.purchaseOrderLine.update({ where: { id: l.poLineId }, data: { qtyInvoiced: { decrement: s4(dec(l.qtyInvoiced)) } } });
      }
      await tx.goodsReturn.update({ where: { id: r.id }, data: { status: 'CREDITED', creditNoteId } });
      await this.audit.record(tx, { actorId, action: 'AP_RETURN_CREDITED', entityType: 'goods_return', entityId: r.id, companyId: r.companyId, data: { creditNoteId, creditExpected: r.creditExpected.toString() } });
    }
    if (creditTotal.lt(expected)) {
      await this.audit.record(tx, { actorId, action: 'AP_RETURN_CREDIT_SHORT', entityType: 'ap_invoice', entityId: creditNoteId, companyId: waiting[0].companyId, data: { expected: s4(expected), credited: s4(creditTotal) } });
    }
    await this.releaseHolds(tx, waiting, actorId, 'Supplier credit note posted for the returned goods');
  }

  /** Close a return without a credit note (approver; reason required). Lifts its holds. */
  async close(user: AuthUser, id: string, note: string) {
    if (!note?.trim()) throw new DomainError('REASON_REQUIRED', 'Say why the return is closed without a credit note');
    return this.prisma.tx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM goods_returns WHERE id = ${id}::uuid FOR UPDATE`;
      const r = await tx.goodsReturn.findUnique({ where: { id }, include: { po: true } });
      if (!r) throw NotFound('Return', id);
      assertScope(user, Permission.AP_APPROVE, r.companyId, r.po.facilityId);
      if (r.status !== 'AWAITING_CREDIT') throw new DomainError('INVALID_STATUS', `Return is ${r.status}`, 409);
      await tx.goodsReturn.update({ where: { id }, data: { status: 'CLOSED', closedBy: user.id, closedAt: new Date(), closeNote: note.trim() } });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_RETURN_CLOSED', entityType: 'goods_return', entityId: id, companyId: r.companyId, data: { note } });
      await this.releaseHolds(tx, [r], user.id, `Return ${r.returnNumber} closed: ${note.trim()}`);
      return this.load(tx, id);
    });
  }

  /** Lift the holds placed by these returns, unless another return still waiting for a credit holds the same invoice. */
  private async releaseHolds(tx: Tx, returns: { id: string; companyId: string; heldInvoiceIds: string[] }[], actorId: string, reason: string) {
    const ids = [...new Set(returns.flatMap((r) => r.heldInvoiceIds))];
    if (!ids.length) return;
    await lockInvoices(tx, ids);
    const doneIds = returns.map((r) => r.id);
    for (const invoiceId of ids) {
      const still = await tx.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM goods_returns
         WHERE status = 'AWAITING_CREDIT' AND ${invoiceId}::uuid = ANY(held_invoice_ids) AND NOT (id = ANY(${doneIds}::uuid[]))`;
      if (still[0].n > 0) continue;
      const inv = await tx.apInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
      if (inv.controlState !== 'ON_HOLD') continue;
      await tx.apInvoice.update({ where: { id: invoiceId }, data: { controlState: 'NONE' } });
      await this.audit.record(tx, { actorId, action: 'AP_CONTROL_NONE', entityType: 'ap_invoice', entityId: invoiceId, companyId: inv.companyId, data: { from: 'ON_HOLD', reason } });
    }
  }

  async list(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.AP_READ, companyId);
    const rows = await this.prisma.goodsReturn.findMany({
      where: { companyId, status: status as Prisma.GoodsReturnWhereInput['status'] },
      include: { po: { select: { poNumber: true, currency: true, supplier: { select: { code: true, name: true } } } }, lines: { include: { poLine: { select: { lineRef: true, description: true, unitPrice: true } } } } },
      orderBy: { returnDate: 'desc' },
      take: 200,
    });
    return this.withInvoices(rows);
  }

  private async load(tx: Tx, id: string) {
    const r = await tx.goodsReturn.findUniqueOrThrow({
      where: { id },
      include: { po: { select: { poNumber: true, currency: true, supplier: { select: { code: true, name: true } } } }, lines: { include: { poLine: { select: { lineRef: true, description: true, unitPrice: true } } } } },
    });
    return (await this.withInvoices([r]))[0];
  }

  private async withInvoices<T extends { heldInvoiceIds: string[]; creditNoteId: string | null }>(rows: T[]) {
    const ids = [...new Set(rows.flatMap((r) => [...r.heldInvoiceIds, ...(r.creditNoteId ? [r.creditNoteId] : [])]))];
    const docs = new Map((ids.length ? await this.prisma.apInvoice.findMany({ where: { id: { in: ids } }, select: { id: true, invoiceNumber: true, controlState: true, total: true } }) : []).map((x) => [x.id, x]));
    return rows.map((r) => ({ ...r, heldInvoices: r.heldInvoiceIds.map((i) => docs.get(i)).filter(Boolean), creditNote: r.creditNoteId ? docs.get(r.creditNoteId) ?? null : null }));
  }
}

/** supplytrack.return.dispatched: goods sent back to the supplier against a PO. */
@Injectable()
export class PurchaseReturnHandler implements EventHandler {
  readonly eventType = 'supplytrack.return.dispatched';
  constructor(private readonly returns: ReturnsService) {}

  async handle(tx: Tx, ev: InboxEvent): Promise<HandlerResult> {
    const r = PurchaseReturnPayload.safeParse(ev.payload);
    if (!r.success) throw new NonRetryableError(`Invalid payload: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const f = await tx.facility.findUnique({ where: { externalId: ev.facilityExtId }, include: { company: true } });
    if (!f) throw new NonRetryableError(`Unknown facility ${ev.facilityExtId}`);
    if (f.company.code !== r.data.company_code) throw new NonRetryableError(`Facility ${f.code} does not belong to company ${r.data.company_code}`);
    return this.returns.ingest(tx, ev, f.companyId, r.data);
  }
}
