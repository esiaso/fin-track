import { Injectable } from '@nestjs/common';
import { ArItem, InboxEvent, PaymentMethod, Prisma, Remittance } from '@prisma/client';
import { PatientPaymentPayload, d, Decimal, Permission } from '@fintrack/shared';
import { randomUUID } from 'crypto';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { HandlerResult } from '../integration/handlers/handler';
import { arControlKey, bumpItem, dec, iso, itemOpen, lockItems, resolveAccounts, s4, sumDec } from './ar-common';
import { AdviceLine, planAllocations } from './remittance-matching';
import { ReceivablesService } from './receivables.service';

export interface RemittanceInput {
  companyId: string;
  payerId: string;
  reference: string;
  receivedDate: string;
  currency: string;
  amount: string;
  method?: PaymentMethod;
  bankMappingKey?: string;
  autoMatch?: boolean;
  lines: { invoiceNumber: string; sourceLineId?: string; claimNumber?: string; amount: string }[];
}

const BANK_FOR_METHOD: Record<string, string> = { CASH: 'BANK:CASH', MPESA: 'BANK:MPESA', CARD: 'BANK:CARD', BANK_TRANSFER: 'BANK:DEFAULT', CHEQUE: 'BANK:DEFAULT' };

/**
 * Cash receipts and their allocation to receivable items.
 *  receipt:     DR Bank / M-PESA / cash office          CR Unapplied receipts
 *  allocation:  DR Unapplied receipts                   CR AR control (item debtor type)
 *  reversal:    DR AR control                           CR Unapplied receipts
 * Cash is never lost or double-applied: remittance.amount_allocated <= amount and each item's settled amount
 * <= its open balance are enforced under row locks and again by DB CHECK constraints.
 */
@Injectable()
export class ReceiptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ar: ReceivablesService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  /** Record a payer remittance (bank credit + advice), post it to unapplied receipts and optionally auto-match. */
  async createRemittance(user: AuthUser, input: RemittanceInput) {
    assertScope(user, Permission.AR_MANAGE, input.companyId);
    return this.prisma.tx(async (tx) => this.load(tx, (await this.createRemittanceInTx(tx, user.id, input)).id));
  }

  /** createRemittance inside the caller's transaction (the caller has checked access). Used by payer file uploads too. */
  async createRemittanceInTx(tx: Tx, actorId: string, input: RemittanceInput): Promise<Remittance> {
    const amount = d(input.amount);
    if (amount.lte(0)) throw new DomainError('INVALID_AMOUNT', 'Remittance amount must be positive');
    const adviceTotal = sumDec(input.lines, (l) => d(l.amount));
    if (adviceTotal.gt(amount)) throw new DomainError('ADVICE_EXCEEDS_CASH', `Advice lines total ${adviceTotal.toFixed(2)} but only ${amount.toFixed(2)} was received`);
    const payer = await tx.payer.findUnique({ where: { id: input.payerId } });
    if (!payer || payer.companyId !== input.companyId) throw NotFound('Payer', input.payerId);
    const company = await tx.company.findUniqueOrThrow({ where: { id: input.companyId } });
    const currency = input.currency.toUpperCase();
    const foreign = currency !== company.baseCurrency;
    const dup = await tx.remittance.findUnique({ where: { companyId_party_reference: { companyId: input.companyId, party: 'PAYER', reference: input.reference } } });
    if (dup) throw new DomainError('DUPLICATE_REMITTANCE', `Remittance ${input.reference} was already recorded`, 409, { id: dup.id });
    const rem = await this.postReceipt(tx, actorId, {
      companyId: input.companyId, party: 'PAYER', payerId: payer.id, reference: input.reference, receivedDate: input.receivedDate, currency, amount,
      // Foreign-currency cash lands in that currency's bank account (mapping BANK:<currency>, A-FX-02).
      method: input.method ?? 'BANK_TRANSFER', bankMappingKey: input.bankMappingKey ?? (foreign ? `BANK:${currency}` : BANK_FOR_METHOD[input.method ?? 'BANK_TRANSFER']), description: `Remittance ${input.reference} from ${payer.name}`,
      lines: input.lines,
    });
    if (input.autoMatch ?? true) await this.autoMatchInTx(tx, rem.id, actorId);
    return rem;
  }

  private async postReceipt(
    tx: Tx,
    actorId: string,
    r: { companyId: string; facilityId?: string | null; party: 'PAYER' | 'PATIENT'; payerId?: string; patientRef?: string; reference: string; receivedDate: string; currency: string; amount: Decimal; method: PaymentMethod; bankMappingKey: string; description: string; lines?: RemittanceInput['lines']; source?: { system: string; entityId: string; eventId: string; correlationId: string; entityType: string; version: number } },
  ): Promise<Remittance> {
    const acct = await resolveAccounts(tx, r.companyId, [r.bankMappingKey, 'AR_UNAPPLIED']);
    const dims = { remittance_reference: r.reference, party: r.party, payer_id: r.payerId ?? null, patient_ref: r.patientRef ?? null };
    const { journal } = await this.journals.postSystemJournal(tx, actorId, {
      companyId: r.companyId,
      facilityId: r.facilityId ?? null,
      journalDate: r.receivedDate,
      description: r.description,
      idempotencyKey: `AR_RECEIPT:${r.party}:${r.reference}`,
      source: r.source ? 'CLINITRACK' : 'FINTRACK',
      sourceEntityType: r.source?.entityType ?? 'ar_remittance',
      sourceEntityId: r.source?.entityId ?? r.reference,
      sourceVersion: r.source?.version,
      sourceEventId: r.source?.eventId,
      correlationId: r.source?.correlationId,
      lines: [
        { accountId: acct.get(r.bankMappingKey)!, currency: r.currency, debit: s4(r.amount), credit: '0', facilityId: r.facilityId ?? null, description: r.description, dimensions: dims },
        { accountId: acct.get('AR_UNAPPLIED')!, currency: r.currency, debit: '0', credit: s4(r.amount), facilityId: r.facilityId ?? null, description: r.description, dimensions: dims },
      ],
    });
    const fxRate = journal.lines.find((l) => l.currency === r.currency.toUpperCase())?.fxRate ?? 1;
    const rem = await tx.remittance.create({
      data: {
        companyId: r.companyId, facilityId: r.facilityId ?? null, party: r.party, payerId: r.payerId ?? null, patientRef: r.patientRef ?? null, reference: r.reference, receivedDate: new Date(r.receivedDate), currency: r.currency, fxRate,
        amount: s4(r.amount), method: r.method, bankMappingKey: r.bankMappingKey, journalId: journal.id, createdBy: actorId, sourceSystem: r.source?.system ?? null, sourceEntityId: r.source?.entityId ?? null,
        lines: r.lines?.length ? { create: r.lines.map((l, i) => ({ lineNo: i + 1, invoiceNumber: l.invoiceNumber, sourceLineId: l.sourceLineId ?? null, claimNumber: l.claimNumber ?? null, amount: s4(d(l.amount)) })) } : undefined,
      },
    });
    await this.audit.record(tx, { actorId, action: 'AR_RECEIPT_POSTED', entityType: 'ar_remittance', entityId: rem.id, companyId: r.companyId, data: { reference: r.reference, amount: s4(r.amount), journalId: journal.id } });
    return rem;
  }

  /** Re-run advice matching for whatever is still unmatched (idempotent: matched amounts are tracked per advice line). */
  async autoMatch(user: AuthUser, remittanceId: string) {
    return this.prisma.tx(async (tx) => {
      const rem = await tx.remittance.findUnique({ where: { id: remittanceId } });
      if (!rem) throw NotFound('Remittance', remittanceId);
      assertScope(user, Permission.AR_MANAGE, rem.companyId);
      await this.autoMatchInTx(tx, remittanceId, user.id);
      return this.load(tx, remittanceId);
    });
  }

  private async autoMatchInTx(tx: Tx, remittanceId: string, actorId: string) {
    await tx.$queryRaw`SELECT id FROM ar_remittances WHERE id = ${remittanceId}::uuid FOR UPDATE`;
    const rem = await tx.remittance.findUniqueOrThrow({ where: { id: remittanceId }, include: { lines: { orderBy: { lineNo: 'asc' } } } });
    if (rem.party !== 'PAYER' || !rem.payerId) return;
    const advice = rem.lines.map((l) => ({ id: l.id, lineNo: l.lineNo, invoiceNumber: l.invoiceNumber, sourceLineId: l.sourceLineId, claimNumber: l.claimNumber, amount: s4(dec(l.amount).minus(dec(l.matchedAmount))) })).filter((l) => d(l.amount).gt(0));
    if (!advice.length) return;
    const plan = await this.planMatch(tx, rem.companyId, rem.payerId, advice, s4(dec(rem.amount).minus(dec(rem.amountAllocated)).minus(dec(rem.amountRefunded)).minus(await pendingRefunds(tx, rem.id))), true);
    const lineIdByNo = new Map(advice.map((a) => [a.lineNo, a.id]));
    if (plan.allocations.length) {
      await this.applyAllocations(tx, rem, plan.allocations.map((a) => ({ itemId: a.itemId, amount: d(a.amount), remittanceLineId: lineIdByNo.get(a.lineNo)! })), actorId, iso(rem.receivedDate));
    }
    for (const a of advice) {
      const res = plan.residues.filter((r) => r.lineNo === a.lineNo);
      await tx.remittanceLine.update({ where: { id: a.id }, data: { matchNote: res.length ? res.map((r) => `${r.reason}: ${r.message} (${d(r.amount).toFixed(2)})`).join('; ') : null } });
    }
  }

  /**
   * Match advice lines to the payer's open items (see planAllocations). With lock=false nothing is locked and
   * nothing changes: payer file uploads use it to preview what applying will do.
   */
  async planMatch(tx: Tx, companyId: string, payerId: string, advice: AdviceLine[], available: string, lock: boolean) {
    const numbers = [...new Set(advice.map((a) => a.invoiceNumber.trim()))];
    const candidates = await tx.arItem.findMany({
      where: { companyId, party: 'PAYER', payerId, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] }, invoice: { invoiceNumber: { in: numbers, mode: 'insensitive' }, status: { not: 'REVERSED' } } },
      select: { id: true },
    });
    if (lock) await lockItems(tx, candidates.map((c) => c.id));
    const items = await tx.arItem.findMany({
      where: { id: { in: candidates.map((c) => c.id) } },
      include: { invoice: { select: { invoiceNumber: true } }, line: { select: { lineNo: true, sourceLineId: true } }, claimLines: { include: { claim: { select: { claimNumber: true, status: true, adjudicatedAt: true } } } } },
    });
    return planAllocations(
      advice,
      items.map((i) => ({ id: i.id, invoiceNumber: i.invoice.invoiceNumber, sourceLineId: i.line.sourceLineId, lineNo: i.line.lineNo, claimNumbers: i.claimLines.filter((c) => c.claim.status !== 'CLOSED').map((c) => c.claim.claimNumber),
        open: s4(itemOpen(i)),
        onHold: i.controlState === 'ON_HOLD',
        approvedUnpaid: Object.fromEntries(i.claimLines.filter((c) => c.claim.adjudicatedAt).map((c) => [c.claim.claimNumber, s4(Decimal.max(d(0), dec(c.approvedAmount).minus(dec(i.amountSettled))))])),
      })),
      available,
    );
  }

  /** Manual allocation by an AR officer, e.g. for advice-less remittances or residues. */
  async allocate(user: AuthUser, remittanceId: string, allocations: { itemId: string; amount: string }[], date?: string) {
    return this.prisma.tx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ar_remittances WHERE id = ${remittanceId}::uuid FOR UPDATE`;
      const rem = await tx.remittance.findUnique({ where: { id: remittanceId } });
      if (!rem) throw NotFound('Remittance', remittanceId);
      assertScope(user, Permission.AR_MANAGE, rem.companyId);
      await this.applyAllocations(tx, rem, allocations.map((a) => ({ itemId: a.itemId, amount: d(a.amount) })), user.id, date ?? iso(rem.receivedDate));
      return this.load(tx, remittanceId);
    });
  }

  /**
   * Validate and apply allocations in one journal. Caller holds the remittance row lock.
   * Items are locked here in id order, then every amount is re-checked against the freshly read open balance.
   */
  private async applyAllocations(tx: Tx, rem: Remittance, allocs: { itemId: string; amount: Decimal; remittanceLineId?: string }[], actorId: string, date: string) {
    if (!allocs.length) return;
    const fresh = await tx.remittance.findUniqueOrThrow({ where: { id: rem.id } });
    // cash already refunded, or in a refund awaiting payment, cannot also be allocated
    const unallocated = dec(fresh.amount).minus(dec(fresh.amountAllocated)).minus(dec(fresh.amountRefunded)).minus(await pendingRefunds(tx, fresh.id));
    const total = sumDec(allocs, (a) => a.amount);
    if (allocs.some((a) => a.amount.lte(0))) throw new DomainError('INVALID_AMOUNT', 'Allocation amounts must be positive');
    if (total.gt(unallocated)) throw new DomainError('OVER_ALLOCATION', `Allocating ${total.toFixed(2)} but only ${unallocated.toFixed(2)} of ${fresh.reference} is unallocated`, 409, { unallocated: s4(unallocated) });

    await lockItems(tx, allocs.map((a) => a.itemId));
    const items = new Map((await tx.arItem.findMany({ where: { id: { in: allocs.map((a) => a.itemId) } }, include: { invoice: { select: { invoiceNumber: true, facilityId: true } } } })).map((i) => [i.id, i]));
    const perItem = new Map<string, Decimal>();
    for (const a of allocs) {
      const it = items.get(a.itemId);
      if (!it || it.companyId !== rem.companyId) throw NotFound('Receivable item', a.itemId);
      if (it.party !== rem.party || (rem.party === 'PAYER' ? it.payerId !== rem.payerId : it.patientRef !== rem.patientRef)) throw new DomainError('WRONG_DEBTOR', `Item on ${it.invoice.invoiceNumber} belongs to a different debtor`);
      if (it.status === 'REVERSED' || it.status === 'SETTLED') throw new DomainError('NOT_OPEN', `Item on ${it.invoice.invoiceNumber} is ${it.status}`, 409);
      if (it.currency !== rem.currency) throw new DomainError('CURRENCY_MISMATCH', `Item on ${it.invoice.invoiceNumber} is in ${it.currency}`);
      perItem.set(it.id, (perItem.get(it.id) ?? d(0)).plus(a.amount));
    }
    for (const [id, amt] of perItem) {
      const it = items.get(id)!;
      const open = itemOpen(it);
      if (amt.gt(open)) throw new DomainError('OVER_ALLOCATION', `${it.invoice.invoiceNumber}: ${amt.toFixed(2)} exceeds the open ${open.toFixed(2)}`, 409, { itemId: id, open: s4(open) });
    }

    // Cash leaves unapplied at the receipt's rate; items clear at their booking rate; the difference is realised (A-FX-03).
    const byType = new Map<string, { type: string; rate: string; amount: Decimal }>();
    for (const a of allocs) {
      const it = items.get(a.itemId)!;
      const k = `${it.debtorType}|${it.fxRate.toString()}`;
      const g = byType.get(k) ?? { type: it.debtorType, rate: it.fxRate.toString(), amount: d(0) };
      g.amount = g.amount.plus(a.amount);
      byType.set(k, g);
    }
    const foreign = rem.currency !== (await tx.company.findUniqueOrThrow({ where: { id: rem.companyId }, select: { baseCurrency: true } })).baseCurrency;
    const acct = await resolveAccounts(tx, rem.companyId, ['AR_UNAPPLIED', ...[...byType.values()].map((g) => arControlKey(g.type)), ...(foreign ? ['FX_REALISED'] : [])]);
    const batch = randomUUID();
    const dims = { remittance_reference: rem.reference, allocation_batch: batch };
    const lines: LineInput[] = [{ accountId: acct.get('AR_UNAPPLIED')!, currency: rem.currency, fxRate: rem.fxRate.toString(), debit: s4(total), credit: '0', facilityId: rem.facilityId, description: `Apply ${rem.reference}`, dimensions: dims }];
    for (const g of byType.values()) lines.push({ accountId: acct.get(arControlKey(g.type))!, currency: rem.currency, fxRate: g.rate, debit: '0', credit: s4(g.amount), facilityId: rem.facilityId, description: `Apply ${rem.reference}`, dimensions: { ...dims, debtor_type: g.type } });
    const { journal } = await this.journals.postSystemJournal(tx, actorId, {
      companyId: rem.companyId,
      facilityId: rem.facilityId,
      journalDate: date,
      description: `Allocate receipt ${rem.reference}`,
      idempotencyKey: `AR_ALLOC:${batch}`,
      source: 'FINTRACK',
      sourceEntityType: 'ar_remittance',
      sourceEntityId: rem.id,
      fxDifferenceAccountId: foreign ? acct.get('FX_REALISED') : undefined,
      lines,
    });
    for (const a of allocs) {
      await tx.arAllocation.create({ data: { remittanceId: rem.id, remittanceLineId: a.remittanceLineId ?? null, itemId: a.itemId, amount: s4(a.amount), journalId: journal.id, createdBy: actorId } });
      if (a.remittanceLineId) await tx.remittanceLine.update({ where: { id: a.remittanceLineId }, data: { matchedAmount: { increment: s4(a.amount) } } });
    }
    for (const [id, amt] of perItem) await bumpItem(tx, id, { amountSettled: amt });
    await this.bumpRemittance(tx, rem.id, total);
    await this.audit.record(tx, { actorId, action: 'AR_ALLOCATED', entityType: 'ar_remittance', entityId: rem.id, companyId: rem.companyId, data: { total: s4(total), items: allocs.length, journalId: journal.id } });
    await this.outbox.add(tx, { aggregateType: 'ar_remittance', aggregateId: rem.id, eventType: 'fintrack.ar_receipt.allocated', payload: { remittanceId: rem.id, reference: rem.reference, total: s4(total), journalId: journal.id } });
  }

  private async bumpRemittance(tx: Tx, id: string, delta: Decimal) {
    const r = await tx.remittance.update({ where: { id }, data: { amountAllocated: { increment: s4(delta) } } });
    await refreshRemittanceStatus(tx, r);
  }

  /** Undo a wrong allocation (needs ar:approve). The cash returns to unapplied; the item reopens. */
  async reverseAllocation(user: AuthUser, allocationId: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const a0 = await tx.arAllocation.findUnique({ where: { id: allocationId }, include: { remittance: true } });
      if (!a0) throw NotFound('Allocation', allocationId);
      assertScope(user, Permission.AR_APPROVE, a0.remittance.companyId);
      await tx.$queryRaw`SELECT id FROM ar_remittances WHERE id = ${a0.remittanceId}::uuid FOR UPDATE`;
      await lockItems(tx, [a0.itemId]);
      const a = await tx.arAllocation.findUniqueOrThrow({ where: { id: allocationId }, include: { item: true, remittance: true } });
      if (a.reversedAt) throw new DomainError('ALREADY_REVERSED', 'Allocation already reversed', 409);
      const company = await tx.company.findUniqueOrThrow({ where: { id: a.remittance.companyId }, select: { baseCurrency: true } });
      const foreign = a.remittance.currency !== company.baseCurrency;
      const acct = await resolveAccounts(tx, a.remittance.companyId, ['AR_UNAPPLIED', arControlKey(a.item.debtorType), ...(foreign ? ['FX_REALISED'] : [])]);
      const dims = { remittance_reference: a.remittance.reference, ar_allocation_id: a.id };
      const date = iso(new Date());
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: a.remittance.companyId,
        facilityId: a.remittance.facilityId,
        journalDate: date,
        description: `Reverse allocation of ${a.remittance.reference}: ${reason}`,
        idempotencyKey: `AR_ALLOC_REV:${a.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'ar_allocation',
        sourceEntityId: a.id,
        fxDifferenceAccountId: foreign ? acct.get('FX_REALISED') : undefined,
        lines: [
          { accountId: acct.get(arControlKey(a.item.debtorType))!, currency: a.remittance.currency, fxRate: a.item.fxRate.toString(), debit: s4(dec(a.amount)), credit: '0', facilityId: a.remittance.facilityId, description: reason, dimensions: dims },
          { accountId: acct.get('AR_UNAPPLIED')!, currency: a.remittance.currency, fxRate: a.remittance.fxRate.toString(), debit: '0', credit: s4(dec(a.amount)), facilityId: a.remittance.facilityId, description: reason, dimensions: dims },
        ],
      });
      await tx.arAllocation.update({ where: { id: a.id }, data: { reversedAt: new Date(), reversedBy: user.id, reversalReason: reason, reversalJournal: journal.id } });
      await bumpItem(tx, a.itemId, { amountSettled: dec(a.amount).neg() });
      if (a.remittanceLineId) await tx.remittanceLine.update({ where: { id: a.remittanceLineId }, data: { matchedAmount: { decrement: s4(dec(a.amount)) } } });
      await this.bumpRemittance(tx, a.remittanceId, dec(a.amount).neg());
      await this.audit.record(tx, { actorId: user.id, action: 'AR_ALLOCATION_REVERSED', entityType: 'ar_allocation', entityId: a.id, companyId: a.remittance.companyId, data: { amount: s4(dec(a.amount)), reason, journalId: journal.id } });
      return tx.arAllocation.findUniqueOrThrow({ where: { id: a.id } });
    });
  }

  /**
   * clinitrack.payment.received: patient payment at the cashier. Posted to unapplied, then applied to the patient's
   * open items (the named invoice first, then oldest due). Anything left is held as a patient deposit.
   * A payment that names its visit (encounter_ref) settles only that visit's invoices: patients pay before the bill is
   * closed, so the invoice usually comes later and takes the money then (applyHeldForVisit).
   */
  async ingestPatientPayment(tx: Tx, ev: InboxEvent, f: { id: string; companyId: string; company: { baseCurrency: string } }, p: PatientPaymentPayload): Promise<HandlerResult> {
    if (p.encounter_ref) await this.lockVisit(tx, f.companyId, p.encounter_ref);
    const currency = p.currency.toUpperCase();
    const foreign = currency !== f.company.baseCurrency;
    const amount = d(p.amount);
    const rem = await this.postReceipt(tx, SYSTEM_ACTOR_ID, {
      companyId: f.companyId, facilityId: f.id, party: 'PATIENT', patientRef: p.patient_ref, reference: p.receipt_number, receivedDate: p.received_date, currency, amount,
      method: p.method === 'BANK_TRANSFER' ? 'BANK_TRANSFER' : p.method, bankMappingKey: foreign ? `BANK:${currency}` : BANK_FOR_METHOD[p.method], description: `Patient receipt ${p.receipt_number}`,
      source: { system: ev.sourceSystem, entityId: ev.sourceEntityId, entityType: ev.sourceEntityType, eventId: ev.id, correlationId: ev.correlationId, version: ev.sourceVersion },
    });
    if (p.cashier_session_id || p.payment_reference || p.encounter_ref) await tx.remittance.update({ where: { id: rem.id }, data: { cashierSessionRef: p.cashier_session_id, paymentReference: p.payment_reference?.trim(), encounterRef: p.encounter_ref } });
    const traces: HandlerResult['traces'] = [{ targetType: 'JOURNAL', targetId: rem.journalId! }, { targetType: 'AR_REMITTANCE', targetId: rem.id }];

    const key = { party: 'PATIENT' as const, patientRef: p.patient_ref };
    let open = (await this.ar.openItemsFor(tx, f.companyId, key)).filter((i) => i.currency === currency && (!p.encounter_ref || i.invoice.encounterRef === p.encounter_ref));
    if (p.invoice_number) open = [...open.filter((i) => i.invoice.invoiceNumber === p.invoice_number), ...open.filter((i) => i.invoice.invoiceNumber !== p.invoice_number)];
    await this.applyInOrder(tx, rem, open, amount, p.received_date);
    return { traces };
  }

  /**
   * Payments held for a visit, applied (oldest first) to the patient's items on its invoices. Runs when an invoice
   * arrives, inside its transaction. Money awaiting refund stays reserved; what the bill does not need stays held.
   */
  async applyHeldForVisit(tx: Tx, companyId: string, v: { patientRef: string; encounterRef: string; currency: string; date: string }) {
    const currency = v.currency.toUpperCase();
    const held = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM ar_remittances
       WHERE company_id = ${companyId}::uuid AND party = 'PATIENT' AND patient_ref = ${v.patientRef} AND encounter_ref = ${v.encounterRef}
         AND currency = ${currency} AND status IN ('UNALLOCATED', 'PARTIALLY_ALLOCATED')
       ORDER BY id FOR UPDATE`;
    if (!held.length) return;
    const rems = await tx.remittance.findMany({ where: { id: { in: held.map((h) => h.id) } }, orderBy: [{ receivedDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] });
    for (const rem of rems) {
      const open = (await this.ar.openItemsFor(tx, companyId, { party: 'PATIENT', patientRef: v.patientRef })).filter((i) => i.currency === currency && i.invoice.encounterRef === v.encounterRef);
      if (!open.length) return;
      const free = dec(rem.amount).minus(dec(rem.amountAllocated)).minus(dec(rem.amountRefunded)).minus(await pendingRefunds(tx, rem.id));
      // Dated when both exist: the invoice's day, or the receipt's if that is later.
      const received = iso(rem.receivedDate);
      await this.applyInOrder(tx, rem, open, free, received > v.date ? received : v.date);
    }
  }

  /** Payments and invoices of one visit are processed one at a time, so neither can miss the other. */
  async lockVisit(tx: Tx, companyId: string, encounterRef: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ar-visit:${companyId}:${encounterRef}`}, 0))`;
  }

  /** Apply up to `available` of a receipt to items, in the order given. Caller holds the receipt. */
  private async applyInOrder(tx: Tx, rem: Remittance, open: ArItem[], available: Decimal, date: string) {
    await lockItems(tx, open.map((i) => i.id));
    const lockedById = new Map((await tx.arItem.findMany({ where: { id: { in: open.map((i) => i.id) } } })).map((i) => [i.id, i]));
    let left = available;
    const allocs: { itemId: string; amount: Decimal }[] = [];
    for (const it of open) {
      if (left.lte(0)) break;
      const o = itemOpen(lockedById.get(it.id)!);
      const take = Decimal.min(o, left);
      if (take.gt(0)) {
        allocs.push({ itemId: it.id, amount: take });
        left = left.minus(take);
      }
    }
    if (allocs.length) await this.applyAllocations(tx, rem, allocs, SYSTEM_ACTOR_ID, date);
  }

  // ───────────── queries ─────────────

  load(tx: Tx | PrismaService, id: string) {
    return tx.remittance.findUniqueOrThrow({
      where: { id },
      include: { lines: { orderBy: { lineNo: 'asc' } }, allocations: { include: { item: { include: { invoice: { select: { id: true, invoiceNumber: true } }, line: { select: { sourceLineId: true, serviceLine: true } } } } }, orderBy: { createdAt: 'asc' } } },
    });
  }

  async get(user: AuthUser, id: string) {
    const r = await this.load(this.prisma, id).catch(() => null);
    if (!r) throw NotFound('Remittance', id);
    assertScope(user, Permission.AR_READ, r.companyId);
    const payer = r.payerId ? await this.prisma.payer.findUnique({ where: { id: r.payerId }, select: { id: true, code: true, name: true } }) : null;
    return { ...r, payer, unallocated: s4(dec(r.amount).minus(dec(r.amountAllocated)).minus(dec(r.amountRefunded))) };
  }

  async list(user: AuthUser, q: { companyId: string; status?: string; party?: string; payerId?: string; take: number; skip: number }) {
    assertScope(user, Permission.AR_READ, q.companyId);
    const where: Prisma.RemittanceWhereInput = { companyId: q.companyId, status: q.status as Remittance['status'] | undefined, party: q.party as Remittance['party'] | undefined, payerId: q.payerId };
    const [rows, total] = await Promise.all([
      this.prisma.remittance.findMany({
        where,
        include: { _count: { select: { lines: true, allocations: true } } },
        orderBy: [{ receivedDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: q.take,
        skip: q.skip,
      }),
      this.prisma.remittance.count({ where }),
    ]);
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId: q.companyId }, select: { id: true, code: true, name: true } })).map((p) => [p.id, p]));
    return { items: rows.map((r) => ({ ...r, payer: r.payerId ? payers.get(r.payerId) ?? null : null, unallocated: s4(dec(r.amount).minus(dec(r.amountAllocated)).minus(dec(r.amountRefunded))) })), total };
  }
}

/** Refunds raised against a receipt but not yet paid (draft or approved): that cash is reserved. */
export async function pendingRefunds(tx: Tx, remittanceId: string): Promise<Decimal> {
  const r = await tx.arRefund.aggregate({ where: { remittanceId, status: { in: ['DRAFT', 'APPROVED'] } }, _sum: { amount: true } });
  return dec(r._sum.amount);
}

/** Allocated or refunded in full = ALLOCATED (nothing unapplied is left). */
export async function refreshRemittanceStatus(tx: Tx, r: { id: string; amount: Prisma.Decimal; amountAllocated: Prisma.Decimal; amountRefunded: Prisma.Decimal; status: string }) {
  const applied = dec(r.amountAllocated).plus(dec(r.amountRefunded));
  const status = applied.isZero() ? 'UNALLOCATED' : applied.gte(dec(r.amount)) ? 'ALLOCATED' : 'PARTIALLY_ALLOCATED';
  if (status !== r.status) await tx.remittance.update({ where: { id: r.id }, data: { status } });
}
