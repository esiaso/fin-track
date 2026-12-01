import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { JournalsService } from '../ledger/journals.service';
import { DomainError, NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { sha256 } from '../common/hash';
import { ApService } from './ap.service';
import { assertApprovalLimit, dec, iso, lockInvoices, resolveAccounts, s4 } from './ap-common';

export interface CreatePrepaymentInput {
  companyId: string;
  facilityId: string;
  supplierId: string;
  poNumber?: string;
  currency: string;
  subtotal: string;
  taxAmount?: string;
  purpose: string;
  requestDate?: string;
  dueDate?: string;
}

/** Open amount of a payable that may be paid or settled now: open, less retention not yet released, less amounts in payment runs. */
export function payableNow(inv: { total: unknown; amountSettled: unknown; retentionAmount: unknown; retentionReleased: unknown }, scheduled: Decimal): Decimal {
  const heldBack = dec(inv.retentionAmount as string).minus(dec(inv.retentionReleased as string));
  return dec(inv.total as string).minus(dec(inv.amountSettled as string)).minus(heldBack).minus(scheduled);
}

/**
 * Supplier prepayments (deposits) and retention releases (Increment 17).
 *
 * A prepayment is an AP document of kind PREPAYMENT raised in FinTrack: DRAFT -> approved by a different person
 * (POSTED: DR Supplier advances / CR AP control) -> paid through an ordinary payment run (DR AP control / CR bank).
 * Once paid, it is applied to the supplier's invoices: DR AP control (the invoice) / CR Supplier advances, so the
 * advance never counts as both paid and owed (A-AP-12).
 */
@Injectable()
export class PrepaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ap: ApService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  // ───────────── prepayments ─────────────

  async create(user: AuthUser, input: CreatePrepaymentInput) {
    assertScope(user, Permission.AP_MANAGE, input.companyId, input.facilityId);
    const currency = input.currency.toUpperCase();
    const subtotal = d(input.subtotal);
    const tax = d(input.taxAmount ?? '0');
    if (subtotal.lte(0) || tax.lt(0)) throw new DomainError('INVALID_AMOUNT', 'The prepayment amount must be positive');
    if (!input.purpose?.trim()) throw new DomainError('PURPOSE_REQUIRED', 'Say what the prepayment is for');
    return this.prisma.tx(async (tx) => {
      const supplier = await tx.supplier.findUnique({ where: { id: input.supplierId } });
      if (!supplier || supplier.companyId !== input.companyId) throw NotFound('Supplier', input.supplierId);
      if (supplier.status !== 'ACTIVE') throw new DomainError('SUPPLIER_BLOCKED', `Supplier ${supplier.code} is blocked`, 409);
      const facility = await tx.facility.findUnique({ where: { id: input.facilityId } });
      if (!facility || facility.companyId !== input.companyId) throw NotFound('Facility', input.facilityId);
      let poId: string | null = null;
      if (input.poNumber) {
        const po = await tx.purchaseOrder.findUnique({ where: { companyId_poNumber: { companyId: input.companyId, poNumber: input.poNumber } } });
        if (!po) throw NotFound('Purchase order', input.poNumber);
        if (po.supplierId !== supplier.id) throw new DomainError('PO_SUPPLIER_MISMATCH', `PO ${po.poNumber} belongs to another supplier`);
        if (po.currency !== currency) throw new DomainError('CURRENCY_MISMATCH', `PO ${po.poNumber} is in ${po.currency}`);
        if (po.status !== 'APPROVED') throw new DomainError('PO_NOT_OPEN', `PO ${po.poNumber} is ${po.status}`, 409);
        poId = po.id;
      }
      const docNo = await this.nextDocNo(tx, input.companyId);
      const date = input.requestDate ?? iso(new Date());
      const total = subtotal.plus(tax);
      const wht = subtotal.mul(dec(supplier.withholdingRate));
      const doc = await tx.apInvoice.create({
        data: {
          companyId: input.companyId,
          facilityId: input.facilityId,
          supplierId: supplier.id,
          poId,
          kind: 'PREPAYMENT',
          invoiceNumber: docNo,
          normalizedNumber: docNo.replace(/[^A-Z0-9]/gi, '').toUpperCase(),
          fingerprint: sha256(`PREPAYMENT|${input.companyId}|${docNo}`),
          invoiceDate: new Date(date),
          dueDate: new Date(input.dueDate ?? date),
          currency,
          subtotal: s4(subtotal),
          taxAmount: s4(tax),
          total: s4(total),
          withholdingAmount: s4(wht),
          status: 'DRAFT',
          matchType: poId ? 'TWO_WAY' : 'NON_PO',
          matchStatus: 'MATCHED',
          sourceSystem: 'FINTRACK',
          sourceEntityId: docNo,
          sourceVersion: 1,
          purpose: input.purpose.trim(),
          preparedBy: user.id,
          lines: { create: [{ lineNo: 1, description: input.purpose.trim(), qty: '1', unitPrice: s4(subtotal), netAmount: s4(subtotal), taxAmount: s4(tax) }] },
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_PREPAYMENT_CREATED', entityType: 'ap_invoice', entityId: doc.id, companyId: input.companyId, data: { docNo, supplier: supplier.code, total: s4(total), currency, poNumber: input.poNumber ?? null } });
      return this.loadOne(tx, doc.id);
    });
  }

  /** Approve (checker != preparer, within approval limit AP_PREPAYMENT) and post DR Supplier advances / CR AP control. */
  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      await lockInvoices(tx, [id]);
      const doc = await this.prepayment(tx, id);
      assertScope(user, Permission.AP_APPROVE, doc.companyId, doc.facilityId);
      if (doc.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Prepayment is ${doc.status}`, 409);
      if (doc.preparedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who raised a prepayment cannot approve it', 403);
      await assertApprovalLimit(tx, user, doc.companyId, 'AP_PREPAYMENT', dec(doc.total), { currency: doc.currency, date: iso(doc.invoiceDate) });
      const acct = await resolveAccounts(tx, doc.companyId, ['SUPPLIER_ADVANCES', 'AP_CONTROL']);
      const dims = { supplier_id: doc.supplierId, ap_invoice_id: doc.id, invoice_number: doc.invoiceNumber };
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: doc.companyId,
        facilityId: doc.facilityId,
        journalDate: iso(doc.invoiceDate),
        description: `Supplier prepayment ${doc.invoiceNumber}`,
        idempotencyKey: `AP_PREPAYMENT:${doc.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'supplier_prepayment',
        sourceEntityId: doc.id,
        lines: [
          { accountId: acct.get('SUPPLIER_ADVANCES')!, currency: doc.currency, debit: s4(dec(doc.total)), credit: '0', facilityId: doc.facilityId, description: doc.purpose ?? doc.invoiceNumber, dimensions: dims },
          { accountId: acct.get('AP_CONTROL')!, currency: doc.currency, debit: '0', credit: s4(dec(doc.total)), facilityId: doc.facilityId, description: `Prepayment ${doc.invoiceNumber}`, dimensions: dims },
        ],
      });
      const used = journal.lines.find((l) => l.currency === doc.currency)?.fxRate;
      const now = new Date();
      await tx.apInvoice.update({ where: { id }, data: { status: 'POSTED', approvedBy: user.id, approvedAt: now, postedAt: now, journalId: journal.id, ...(used ? { fxRate: used } : {}) } });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_PREPAYMENT_APPROVED', entityType: 'ap_invoice', entityId: id, companyId: doc.companyId, data: { journalId: journal.id, total: s4(dec(doc.total)) } });
      await this.outbox.add(tx, { aggregateType: 'ap_invoice', aggregateId: id, eventType: 'fintrack.ap_prepayment.approved', payload: { prepaymentId: id, docNo: doc.invoiceNumber, journalId: journal.id } });
      return this.loadOne(tx, id);
    });
  }

  /** Reject a draft prepayment (it is kept, marked REVERSED, never posted). */
  async reject(user: AuthUser, id: string, note: string) {
    return this.prisma.tx(async (tx) => {
      await lockInvoices(tx, [id]);
      const doc = await this.prepayment(tx, id);
      assertScope(user, Permission.AP_APPROVE, doc.companyId, doc.facilityId);
      if (doc.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Prepayment is ${doc.status}`, 409);
      await tx.apInvoice.update({ where: { id }, data: { status: 'REVERSED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_PREPAYMENT_REJECTED', entityType: 'ap_invoice', entityId: id, companyId: doc.companyId, data: { note } });
      return this.loadOne(tx, id);
    });
  }

  /**
   * Apply a paid prepayment to an invoice of the same supplier and currency: DR AP control (at the invoice's rate) /
   * CR Supplier advances (at the prepayment's rate); any difference is a realised exchange difference.
   */
  async apply(user: AuthUser, id: string, input: { invoiceId: string; amount: string }) {
    const amount = d(input.amount);
    if (amount.lte(0)) throw new DomainError('INVALID_AMOUNT', 'The amount to apply must be positive');
    return this.prisma.tx(async (tx) => {
      await lockInvoices(tx, [id, input.invoiceId]);
      const doc = await this.prepayment(tx, id);
      assertScope(user, Permission.AP_MANAGE, doc.companyId, doc.facilityId);
      const inv = await tx.apInvoice.findUnique({ where: { id: input.invoiceId } });
      if (!inv || inv.companyId !== doc.companyId) throw NotFound('AP invoice', input.invoiceId);
      if (inv.kind !== 'INVOICE') throw new DomainError('NOT_AN_INVOICE', `${inv.invoiceNumber} is a ${inv.kind.toLowerCase().replace('_', ' ')}`);
      if (inv.supplierId !== doc.supplierId) throw new DomainError('SUPPLIER_MISMATCH', `${inv.invoiceNumber} belongs to another supplier`);
      if (inv.currency !== doc.currency) throw new DomainError('CURRENCY_MISMATCH', `${inv.invoiceNumber} is in ${inv.currency}; the prepayment is in ${doc.currency}`);
      if (!['POSTED', 'PARTIALLY_SETTLED'].includes(inv.status)) throw new DomainError('NOT_PAYABLE', `${inv.invoiceNumber} is ${inv.status}`, 409);
      if (inv.controlState !== 'NONE') throw new DomainError('NOT_PAYABLE', `${inv.invoiceNumber} is ${inv.controlState}`, 409);
      const available = dec(doc.amountSettled).minus(dec(doc.prepaymentApplied));
      if (amount.gt(available)) {
        throw new DomainError('PREPAYMENT_NOT_AVAILABLE', `Only ${available.toFixed(2)} of ${doc.invoiceNumber} has been paid and not yet applied`, 409, { available: s4(available) });
      }
      const payable = payableNow(inv, await this.ap.scheduledAmount(tx, inv.id));
      if (amount.gt(payable)) {
        throw new DomainError('OVER_ALLOCATION', `${inv.invoiceNumber}: ${amount.toFixed(2)} exceeds payable ${Decimal.max(payable, 0).toFixed(2)} (open, less retention and amounts already scheduled)`, 409, { payable: s4(payable) });
      }
      const company = await tx.company.findUniqueOrThrow({ where: { id: doc.companyId }, select: { baseCurrency: true } });
      const foreign = doc.currency !== company.baseCurrency;
      const acct = await resolveAccounts(tx, doc.companyId, ['AP_CONTROL', 'SUPPLIER_ADVANCES', ...(foreign ? ['FX_REALISED'] : [])]);
      const date = iso(new Date());
      const dims = { supplier_id: inv.supplierId, ap_invoice_id: inv.id, prepayment_id: doc.id };
      const alloc = await tx.apAllocation.create({ data: { invoiceId: inv.id, sourceType: 'PREPAYMENT', sourceId: doc.id, amount: s4(amount), createdBy: user.id } });
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: doc.companyId,
        facilityId: inv.facilityId,
        journalDate: date,
        description: `Prepayment ${doc.invoiceNumber} applied to ${inv.invoiceNumber}`,
        idempotencyKey: `AP_PREPAYMENT_APPLY:${alloc.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'supplier_prepayment_application',
        sourceEntityId: alloc.id,
        fxDifferenceAccountId: foreign ? acct.get('FX_REALISED') : undefined,
        lines: [
          { accountId: acct.get('AP_CONTROL')!, currency: inv.currency, fxRate: inv.fxRate.toString(), debit: s4(amount), credit: '0', facilityId: inv.facilityId, description: `Apply ${doc.invoiceNumber} to ${inv.invoiceNumber}`, dimensions: dims },
          { accountId: acct.get('SUPPLIER_ADVANCES')!, currency: doc.currency, fxRate: doc.fxRate.toString(), debit: '0', credit: s4(amount), facilityId: doc.facilityId, description: `Apply ${doc.invoiceNumber} to ${inv.invoiceNumber}`, dimensions: dims },
        ],
      });
      await tx.apAllocation.update({ where: { id: alloc.id }, data: { journalId: journal.id } });
      await this.ap.bumpSettlement(tx, inv.id, amount);
      await tx.apInvoice.update({ where: { id: doc.id }, data: { prepaymentApplied: { increment: s4(amount) } } });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_PREPAYMENT_APPLIED', entityType: 'ap_invoice', entityId: inv.id, companyId: doc.companyId, data: { prepaymentId: doc.id, allocationId: alloc.id, amount: s4(amount), journalId: journal.id } });
      return this.loadOne(tx, doc.id);
    });
  }

  /** Undo an application (wrong invoice): reverse its journal and restore both balances. Approver only. */
  async unapply(user: AuthUser, allocationId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const a = await tx.apAllocation.findUnique({ where: { id: allocationId } });
      if (!a || a.sourceType !== 'PREPAYMENT') throw NotFound('Prepayment application', allocationId);
      await lockInvoices(tx, [a.invoiceId, a.sourceId]);
      const doc = await this.prepayment(tx, a.sourceId);
      assertScope(user, Permission.AP_APPROVE, doc.companyId, doc.facilityId);
      const fresh = await tx.apAllocation.findUniqueOrThrow({ where: { id: allocationId } });
      if (fresh.reversedAt) throw new DomainError('ALREADY_REVERSED', 'This application was already undone', 409);
      if (fresh.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who applied the prepayment cannot undo it', 403);
      if (fresh.journalId) {
        const j = await tx.journal.findUniqueOrThrow({ where: { id: fresh.journalId }, include: { lines: true } });
        await this.journals.reverseInTx(tx, j, user.id, `Prepayment application undone: ${reason}`);
      }
      await tx.apAllocation.update({ where: { id: allocationId }, data: { reversedAt: new Date() } });
      await this.ap.bumpSettlement(tx, a.invoiceId, dec(a.amount).neg());
      await tx.apInvoice.update({ where: { id: doc.id }, data: { prepaymentApplied: { decrement: s4(dec(a.amount)) } } });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_PREPAYMENT_UNAPPLIED', entityType: 'ap_invoice', entityId: a.invoiceId, companyId: doc.companyId, data: { prepaymentId: doc.id, allocationId, amount: a.amount.toString(), reason } });
      return this.loadOne(tx, doc.id);
    });
  }

  async list(user: AuthUser, companyId: string, q: { supplierId?: string; status?: string } = {}) {
    assertScope(user, Permission.AP_READ, companyId);
    const where: Prisma.ApInvoiceWhereInput = { companyId, kind: 'PREPAYMENT', supplierId: q.supplierId, status: q.status as Prisma.ApInvoiceWhereInput['status'] };
    const rows = await this.prisma.apInvoice.findMany({ where, include: { supplier: { select: { code: true, name: true } }, po: { select: { poNumber: true } } }, orderBy: [{ invoiceDate: 'desc' }, { createdAt: 'desc' }], take: 200 });
    return rows.map((r) => this.view(r));
  }

  async get(user: AuthUser, id: string) {
    const doc = await this.loadOne(this.prisma, id).catch(() => null);
    if (!doc) throw NotFound('Prepayment', id);
    assertScope(user, Permission.AP_READ, doc.companyId, doc.facilityId);
    return doc;
  }

  /** Paid prepayments with an unapplied balance, for one supplier (offered when an invoice is opened). */
  async availableFor(user: AuthUser, invoiceId: string) {
    const inv = await this.prisma.apInvoice.findUnique({ where: { id: invoiceId } });
    if (!inv) throw NotFound('AP invoice', invoiceId);
    assertScope(user, Permission.AP_READ, inv.companyId, inv.facilityId);
    const rows = await this.prisma.apInvoice.findMany({ where: { companyId: inv.companyId, supplierId: inv.supplierId, currency: inv.currency, kind: 'PREPAYMENT', status: { in: ['PARTIALLY_SETTLED', 'SETTLED'] } }, include: { supplier: { select: { code: true, name: true } }, po: { select: { poNumber: true } } }, orderBy: { invoiceDate: 'asc' } });
    return rows.map((r) => this.view(r)).filter((r) => d(r.available).gt(0));
  }

  private view<T extends { total: Prisma.Decimal; amountSettled: Prisma.Decimal; prepaymentApplied: Prisma.Decimal }>(r: T) {
    return { ...r, unpaid: s4(dec(r.total).minus(dec(r.amountSettled))), available: s4(dec(r.amountSettled).minus(dec(r.prepaymentApplied))) };
  }

  private async prepayment(tx: Tx, id: string) {
    const doc = await tx.apInvoice.findUnique({ where: { id } });
    if (!doc || doc.kind !== 'PREPAYMENT') throw NotFound('Prepayment', id);
    return doc;
  }

  private async loadOne(tx: Tx | PrismaService, id: string) {
    const doc = await tx.apInvoice.findUniqueOrThrow({
      where: { id },
      include: { supplier: { select: { id: true, code: true, name: true } }, po: { select: { poNumber: true } }, runItems: { include: { run: { select: { runNo: true, status: true } } } } },
    });
    if (doc.kind !== 'PREPAYMENT') throw NotFound('Prepayment', id);
    const applications = await tx.apAllocation.findMany({ where: { sourceType: 'PREPAYMENT', sourceId: id }, include: { invoice: { select: { id: true, invoiceNumber: true } } }, orderBy: { createdAt: 'asc' } });
    return { ...this.view(doc), applications };
  }

  private async nextDocNo(tx: Tx, companyId: string) {
    await tx.documentSequence.upsert({ where: { companyId_docType: { companyId, docType: 'AP_PREPAYMENT' } }, update: {}, create: { companyId, docType: 'AP_PREPAYMENT', prefix: 'ADV' } });
    const rows = await tx.$queryRaw<{ v: number; prefix: string }[]>`
      UPDATE document_sequences SET next_value = next_value + 1 WHERE company_id = ${companyId}::uuid AND doc_type = 'AP_PREPAYMENT' RETURNING next_value - 1 AS v, prefix`;
    return `${rows[0].prefix}-${String(rows[0].v).padStart(6, '0')}`;
  }

  // ───────────── retention release ─────────────

  async requestRetentionRelease(user: AuthUser, invoiceId: string, input: { amount: string; reason: string }) {
    const amount = d(input.amount);
    if (amount.lte(0)) throw new DomainError('INVALID_AMOUNT', 'The amount to release must be positive');
    if (!input.reason?.trim()) throw new DomainError('REASON_REQUIRED', 'Give the reason for releasing retention (for example, the defects period has ended)');
    return this.prisma.tx(async (tx) => {
      await lockInvoices(tx, [invoiceId]);
      const inv = await tx.apInvoice.findUnique({ where: { id: invoiceId } });
      if (!inv) throw NotFound('AP invoice', invoiceId);
      assertScope(user, Permission.AP_MANAGE, inv.companyId, inv.facilityId);
      if (inv.kind !== 'INVOICE' || !['POSTED', 'PARTIALLY_SETTLED'].includes(inv.status)) throw new DomainError('INVALID_STATUS', `${inv.invoiceNumber} is not an open posted invoice`, 409);
      const pending = await tx.apRetentionRelease.aggregate({ where: { invoiceId, status: 'REQUESTED' }, _sum: { amount: true } });
      const held = dec(inv.retentionAmount).minus(dec(inv.retentionReleased)).minus(dec(pending._sum.amount));
      if (amount.gt(held)) throw new DomainError('OVER_RELEASE', `Only ${Decimal.max(held, 0).toFixed(2)} of retention on ${inv.invoiceNumber} is still held and not already requested`, 409, { held: s4(held) });
      const r = await tx.apRetentionRelease.create({ data: { companyId: inv.companyId, invoiceId, amount: s4(amount), reason: input.reason.trim(), requestedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'AP_RETENTION_RELEASE_REQUESTED', entityType: 'ap_invoice', entityId: invoiceId, companyId: inv.companyId, data: { releaseId: r.id, amount: s4(amount), reason: r.reason } });
      return r;
    });
  }

  async decideRetentionRelease(user: AuthUser, releaseId: string, decision: 'APPROVED' | 'REJECTED', note?: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.apRetentionRelease.findUnique({ where: { id: releaseId } });
      if (!r0) throw NotFound('Retention release', releaseId);
      await lockInvoices(tx, [r0.invoiceId]);
      await tx.$queryRaw`SELECT id FROM ap_retention_releases WHERE id = ${releaseId}::uuid FOR UPDATE`;
      const r = await tx.apRetentionRelease.findUniqueOrThrow({ where: { id: releaseId }, include: { invoice: true } });
      assertScope(user, Permission.AP_APPROVE, r.companyId, r.invoice.facilityId);
      if (r.status !== 'REQUESTED') throw new DomainError('INVALID_STATUS', `Release is ${r.status}`, 409);
      if (r.requestedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who asked for the release cannot decide it', 403);
      if (decision === 'APPROVED') {
        await assertApprovalLimit(tx, user, r.companyId, 'AP_RETENTION_RELEASE', dec(r.amount), { currency: r.invoice.currency, date: iso(new Date()) });
        await tx.apInvoice.update({ where: { id: r.invoiceId }, data: { retentionReleased: { increment: s4(dec(r.amount)) } } });
      } else if (!note?.trim()) throw new DomainError('REASON_REQUIRED', 'Give a reason for rejecting the release');
      const out = await tx.apRetentionRelease.update({ where: { id: releaseId }, data: { status: decision, decidedBy: user.id, decidedAt: new Date(), decisionNote: note ?? null } });
      await this.audit.record(tx, { actorId: user.id, action: `AP_RETENTION_RELEASE_${decision}`, entityType: 'ap_invoice', entityId: r.invoiceId, companyId: r.companyId, data: { releaseId, amount: r.amount.toString(), note: note ?? null } });
      return out;
    });
  }

  async retentionReleases(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.AP_READ, companyId);
    return this.prisma.apRetentionRelease.findMany({
      where: { companyId, status: status as Prisma.ApRetentionReleaseWhereInput['status'] },
      include: { invoice: { select: { id: true, invoiceNumber: true, currency: true, retentionAmount: true, retentionReleased: true, supplier: { select: { code: true, name: true } } } } },
      orderBy: { requestedAt: 'desc' },
      take: 200,
    });
  }

  /** Invoices still holding retention (for the release screen). */
  async retentionHeld(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AP_READ, companyId);
    const rows = await this.prisma.$queryRaw<{ id: string; invoice_number: string; currency: string; retention_amount: Prisma.Decimal; retention_released: Prisma.Decimal; supplier_code: string; supplier_name: string; invoice_date: Date; requested: Prisma.Decimal }[]>`
      SELECT i.id, i.invoice_number, i.currency, i.retention_amount, i.retention_released, s.code AS supplier_code, s.name AS supplier_name, i.invoice_date,
             COALESCE((SELECT SUM(r.amount) FROM ap_retention_releases r WHERE r.invoice_id = i.id AND r.status = 'REQUESTED'), 0) AS requested
        FROM ap_invoices i JOIN suppliers s ON s.id = i.supplier_id
       WHERE i.company_id = ${companyId}::uuid AND i.kind = 'INVOICE' AND i.status IN ('POSTED', 'PARTIALLY_SETTLED')
         AND i.retention_amount > i.retention_released
       ORDER BY i.invoice_date`;
    return rows.map((r) => ({
      id: r.id,
      invoiceNumber: r.invoice_number,
      currency: r.currency,
      supplier: { code: r.supplier_code, name: r.supplier_name },
      invoiceDate: r.invoice_date,
      retention: s4(dec(r.retention_amount)),
      released: s4(dec(r.retention_released)),
      requested: s4(dec(r.requested)),
      held: s4(dec(r.retention_amount).minus(dec(r.retention_released))),
    }));
  }
}
