import { Injectable } from '@nestjs/common';
import { PaymentMethod } from '@prisma/client';
import { d, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService } from '../ledger/journals.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { pendingRefunds, refreshRemittanceStatus } from '../ar/receipts.service';
import { assertApprovalLimit, dec, iso, nextDocNo, resolveAccounts, s4, SOD } from './cash-common';

const BANK_FOR_METHOD: Record<string, string> = { CASH: 'BANK:CASH', MPESA: 'BANK:MPESA', CARD: 'BANK:CARD', BANK_TRANSFER: 'BANK:DEFAULT', CHEQUE: 'BANK:DEFAULT' };

/**
 * Refunds of unapplied cash (an overpayment or an unused patient deposit). Prepared by AR, approved by a different
 * person with ar:approve within the AR_REFUND limit, and paid by treasury (not the preparer). Only a paid refund posts:
 * DR unapplied receipts / CR bank. A returned refund is reversed and the cash is unapplied again. Cash in a pending
 * refund cannot be allocated to invoices, and allocated cash cannot be refunded.
 */
@Injectable()
export class RefundsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly journals: JournalsService) {}

  private async lockRemittance(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT id FROM ar_remittances WHERE id = ${id}::uuid FOR UPDATE`;
    const r = await tx.remittance.findUnique({ where: { id } });
    if (!r) throw NotFound('Receipt', id);
    return r;
  }

  private async lockRefund(tx: Tx, id: string) {
    const f0 = await tx.arRefund.findUnique({ where: { id } });
    if (!f0) throw NotFound('Refund', id);
    const rem = await this.lockRemittance(tx, f0.remittanceId);
    const f = await tx.arRefund.findUniqueOrThrow({ where: { id } });
    return { f, rem };
  }

  async create(user: AuthUser, input: { remittanceId: string; amount: string; reason: string; method?: PaymentMethod; bankMappingKey?: string }) {
    return this.prisma.tx(async (tx) => {
      const rem = await this.lockRemittance(tx, input.remittanceId);
      assertScope(user, Permission.AR_MANAGE, rem.companyId, rem.facilityId);
      const amount = d(input.amount);
      if (amount.lte(0)) throw new DomainError('INVALID_AMOUNT', 'Refund amount must be positive', 422);
      const available = dec(rem.amount).minus(dec(rem.amountAllocated)).minus(dec(rem.amountRefunded)).minus(await pendingRefunds(tx, rem.id));
      if (amount.gt(available)) throw new DomainError('OVER_REFUND', `Refunding ${amount.toFixed(2)} but only ${available.toFixed(2)} of ${rem.reference} is unapplied and not already being refunded`, 409, { available: s4(available) });
      const method = input.method ?? rem.method;
      const company = await tx.company.findUniqueOrThrow({ where: { id: rem.companyId }, select: { baseCurrency: true } });
      // A foreign-currency receipt is refunded from the account it came into, unless treasury names another.
      const bankKey = input.bankMappingKey ?? (rem.currency !== company.baseCurrency ? rem.bankMappingKey : BANK_FOR_METHOD[method] ?? 'BANK:DEFAULT');
      const refundNo = await nextDocNo(tx, rem.companyId, 'AR_REFUND', 'RFD');
      const f = await tx.arRefund.create({ data: { companyId: rem.companyId, remittanceId: rem.id, refundNo, amount: s4(amount), currency: rem.currency, reason: input.reason, method, bankMappingKey: bankKey, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_REFUND_DRAFTED', entityType: 'ar_refund', entityId: f.id, companyId: f.companyId, data: { refundNo, receipt: rem.reference, amount: s4(amount) } });
      return f;
    });
  }

  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const { f, rem } = await this.lockRefund(tx, id);
      assertScope(user, Permission.AR_APPROVE, f.companyId, rem.facilityId);
      if (f.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Refund is ${f.status}`, 409);
      if (f.createdBy === user.id) throw SOD('refund');
      await assertApprovalLimit(tx, user, f.companyId, 'AR_REFUND', dec(f.amount), { currency: f.currency, date: iso(new Date()) });
      const out = await tx.arRefund.update({ where: { id }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_REFUND_APPROVED', entityType: 'ar_refund', entityId: id, companyId: f.companyId, data: { refundNo: f.refundNo } });
      return out;
    });
  }

  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const { f, rem } = await this.lockRefund(tx, id);
      assertScope(user, f.createdBy === user.id ? Permission.AR_MANAGE : Permission.AR_APPROVE, f.companyId, rem.facilityId);
      if (!['DRAFT', 'APPROVED'].includes(f.status)) throw new DomainError('INVALID_STATUS', `Refund is ${f.status}`, 409);
      const out = await tx.arRefund.update({ where: { id }, data: { status: 'REJECTED', failureReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_REFUND_REJECTED', entityType: 'ar_refund', entityId: id, companyId: f.companyId, data: { reason } });
      return out;
    });
  }

  /** Treasury records the bank result: PAID posts, FAILED releases the reservation, RETURNED reverses a paid refund. */
  async execute(user: AuthUser, id: string, input: { result: 'PAID' | 'FAILED' | 'RETURNED'; bankReference?: string; valueDate?: string; reason?: string }) {
    return this.prisma.tx(async (tx) => {
      const { f, rem } = await this.lockRefund(tx, id);
      assertScope(user, Permission.CASH_MANAGE, f.companyId, rem.facilityId);
      if (f.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The person who prepared the refund cannot pay it', 403);
      const amount = dec(f.amount);
      if (input.result === 'PAID') {
        if (f.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Refund is ${f.status}`, 409);
        if (!input.bankReference) throw new DomainError('VALIDATION', 'A paid refund needs the bank reference', 422);
        const company = await tx.company.findUniqueOrThrow({ where: { id: f.companyId }, select: { baseCurrency: true } });
        const foreign = f.currency !== company.baseCurrency;
        const acct = await resolveAccounts(tx, f.companyId, ['AR_UNAPPLIED', f.bankMappingKey, ...(foreign ? ['FX_REALISED'] : [])]);
        const dims = { refund: f.refundNo, receipt: rem.reference, bank_reference: input.bankReference, ...(rem.payerId ? { payer_id: rem.payerId } : { patient_ref: rem.patientRef }) };
        const { journal } = await this.journals.postSystemJournal(tx, user.id, {
          companyId: f.companyId,
          facilityId: rem.facilityId,
          journalDate: input.valueDate ?? iso(new Date()),
          description: `Refund ${f.refundNo} of unapplied receipt ${rem.reference}`,
          idempotencyKey: `AR_REFUND:${f.id}`,
          source: 'FINTRACK',
          sourceEntityType: 'ar_refund',
          sourceEntityId: f.id,
          // Unapplied cash leaves at the receipt's rate; the bank pays at the rate of the day (A-FX-03).
          fxDifferenceAccountId: foreign ? acct.get('FX_REALISED') : undefined,
          lines: [
            { accountId: acct.get('AR_UNAPPLIED')!, currency: f.currency, fxRate: rem.fxRate.toString(), debit: s4(amount), credit: '0', facilityId: rem.facilityId, description: `Refund ${f.refundNo}`, dimensions: dims },
            { accountId: acct.get(f.bankMappingKey)!, currency: f.currency, debit: '0', credit: s4(amount), facilityId: rem.facilityId, description: `${f.refundNo} ${input.bankReference}`, dimensions: dims },
          ],
        });
        const r = await tx.remittance.update({ where: { id: rem.id }, data: { amountRefunded: { increment: s4(amount) } } });
        await refreshRemittanceStatus(tx, r);
        const out = await tx.arRefund.update({ where: { id }, data: { status: 'PAID', paidBy: user.id, paidAt: new Date(), bankReference: input.bankReference, journalId: journal.id } });
        await this.audit.record(tx, { actorId: user.id, action: 'AR_REFUND_PAID', entityType: 'ar_refund', entityId: id, companyId: f.companyId, data: { refundNo: f.refundNo, journalId: journal.id } });
        return out;
      }
      if (input.result === 'FAILED') {
        if (f.status !== 'APPROVED') throw new DomainError('INVALID_STATUS', `Refund is ${f.status}`, 409);
        const out = await tx.arRefund.update({ where: { id }, data: { status: 'FAILED', failureReason: input.reason ?? 'Failed at the bank' } });
        await this.audit.record(tx, { actorId: user.id, action: 'AR_REFUND_FAILED', entityType: 'ar_refund', entityId: id, companyId: f.companyId, data: { reason: input.reason } });
        return out;
      }
      if (f.status !== 'PAID' || !f.journalId) throw new DomainError('INVALID_STATUS', `Only a paid refund can be returned (refund is ${f.status})`, 409);
      const j = await tx.journal.findUniqueOrThrow({ where: { id: f.journalId }, include: { lines: true } });
      const rev = await this.journals.reverseInTx(tx, j, user.id, `Refund ${f.refundNo} returned: ${input.reason ?? 'bank return'}`, input.valueDate);
      const r = await tx.remittance.update({ where: { id: rem.id }, data: { amountRefunded: { decrement: s4(amount) } } });
      await refreshRemittanceStatus(tx, r);
      const out = await tx.arRefund.update({ where: { id }, data: { status: 'FAILED', failureReason: input.reason ?? 'Returned by the bank' } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_REFUND_RETURNED', entityType: 'ar_refund', entityId: id, companyId: f.companyId, data: { reversal: rev.id } });
      return out;
    });
  }

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const rows = await this.prisma.arRefund.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 300 });
    const rems = await this.prisma.remittance.findMany({ where: { id: { in: rows.map((r) => r.remittanceId) } }, select: { id: true, reference: true, party: true, payerId: true, patientRef: true, amount: true, amountAllocated: true, amountRefunded: true } });
    const rm = new Map(rems.map((r) => [r.id, r]));
    return rows.map((r) => ({ ...r, receipt: rm.get(r.remittanceId) ?? null }));
  }

  /** Receipts with unapplied cash that could be refunded. */
  async candidates(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const rows = await this.prisma.$queryRaw<{ id: string; reference: string; party: string; payer_id: string | null; patient_ref: string | null; received_date: Date; currency: string; available: string }[]>`
      SELECT r.id, r.reference, r.party::text, r.payer_id, r.patient_ref, r.received_date, r.currency,
             (r.amount - r.amount_allocated - r.amount_refunded - COALESCE((SELECT SUM(f.amount) FROM ar_refunds f WHERE f.remittance_id = r.id AND f.status IN ('DRAFT', 'APPROVED')), 0))::text AS available
        FROM ar_remittances r
       WHERE r.company_id = ${companyId}::uuid AND r.amount - r.amount_allocated - r.amount_refunded > 0
       ORDER BY r.received_date DESC LIMIT 300`;
    return rows.filter((r) => d(r.available).gt(0)).map((r) => ({ id: r.id, reference: r.reference, party: r.party, payerId: r.payer_id, patientRef: r.patient_ref, receivedDate: iso(r.received_date), currency: r.currency, available: s4(d(r.available)) }));
  }
}
