import { Injectable } from '@nestjs/common';
import { ArInvoice, ArItem, InboxEvent, Prisma } from '@prisma/client';
import { CliniTrackInvoiceCreditedPayload, CliniTrackInvoiceFinalizedPayload, d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { JournalsService, LineInput } from '../ledger/journals.service';
import { DomainError, NotFound } from '../common/errors';
import { SYSTEM_ACTOR_ID } from '../common/system-actor';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { HandlerResult, NonRetryableError } from '../integration/handlers/handler';
import { addDays, arControlKey, bumpItem, daysBetween, dec, iso, itemOpen, lockItems, resolveAccounts, s4, sumDec } from './ar-common';
import { AGEING_BUCKETS, bucketFor } from './remittance-matching';
import { logAccess } from '../privacy/access-log';
import { PriceCheckService } from '../tariff/price-check.service';

type Facility = { id: string; companyId: string; company: { id: string; code: string; baseCurrency: string } };

/** Debtor key used by ageing, statements and collections: a payer, or a pseudonymous patient. */
export interface DebtorKey {
  party: 'PAYER' | 'PATIENT';
  payerId?: string | null;
  patientRef?: string | null;
}

/**
 * Receivables sub-ledger: recognition of CliniTrack invoices split by responsible party, credit notes, transfers of
 * rejected payer shares to patients, disputes, ageing, debtor statements and the AR control reconciliation.
 */
@Injectable()
export class ReceivablesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly priceCheck: PriceCheckService,
  ) {}

  // ═════════════ ingestion (called by CliniTrack handlers inside the inbox transaction) ═════════════

  /**
   * clinitrack.invoice.finalized -> receivable items per line and party + one revenue recognition journal:
   *   DR AR control (payer type)  payer shares     DR AR control (patients)  patient shares
   *   CR Revenue (per mapping)    line amounts
   * A newer source_version supersedes the old one (reversal + repost) only while the old one has no activity.
   */
  async ingestInvoice(tx: Tx, ev: InboxEvent, f: Facility, p: CliniTrackInvoiceFinalizedPayload): Promise<HandlerResult> {
    const company = f.company;
    const selfPay = p.debtor_type === 'PATIENT';

    let payer: { id: string; type: string; creditTermsDays: number } | null = null;
    if (!selfPay) {
      if (!p.payer_code) throw new NonRetryableError(`payer_code is required for ${p.debtor_type} invoices`);
      payer = await tx.payer.findUnique({ where: { companyId_code: { companyId: company.id, code: p.payer_code } } });
      // Unknown payer is a master-data gap: retry, then dead-letter until finance sets the payer up and replays.
      if (!payer) throw new Error(`Payer ${p.payer_code} is not configured in FinTrack`);
      if (payer.type !== p.debtor_type) throw new NonRetryableError(`Payer ${p.payer_code} is ${payer.type}, invoice says ${p.debtor_type}`);
    }

    const split = p.lines.map((l) => {
      const amount = d(l.amount);
      if (amount.lt(0)) throw new NonRetryableError(`Line ${l.line_id}: negative amounts must be sent as clinitrack.invoice.credited`);
      const patient = selfPay ? amount : d(l.patient_share ?? '0');
      if (patient.lt(0) || patient.gt(amount)) throw new NonRetryableError(`Line ${l.line_id}: patient_share ${patient.toFixed(2)} must be between 0 and ${amount.toFixed(2)}`);
      return { ...l, amount, patient, payer: amount.minus(patient) };
    });
    const total = sumDec(split, (l) => l.amount);
    if (total.lte(0)) throw new NonRetryableError('Invoice total must be positive; credit notes use clinitrack.invoice.credited');
    const patientTotal = sumDec(split, (l) => l.patient);
    const payerTotal = total.minus(patientTotal);
    if (patientTotal.gt(0) && !p.patient_ref) throw new NonRetryableError('patient_ref is required when any line has a patient share');

    const payerKey = arControlKey(p.debtor_type);
    const patientKey = arControlKey('PATIENT');
    const keys = [...(payerTotal.gt(0) ? [payerKey] : []), ...(patientTotal.gt(0) ? [patientKey] : []), ...split.map((l) => `REVENUE:${l.revenue_mapping_key}`)];
    const acct = await resolveAccounts(tx, company.id, keys);

    const traces: HandlerResult['traces'] = [];
    traces.push(...(await this.supersede(tx, ev, company.id, p.invoice_date)));

    const deps = await tx.department.findMany({ where: { facilityId: f.id } });
    const deptByCode = new Map(deps.map((x) => [x.code, x.id]));
    const traceRef = { invoice_number: p.invoice_number, source_entity_id: ev.sourceEntityId, source_version: ev.sourceVersion };
    const lines: LineInput[] = [];
    if (payerTotal.gt(0)) {
      lines.push({ accountId: acct.get(payerKey)!, currency: p.currency, debit: s4(payerTotal), credit: '0', facilityId: f.id, description: `Invoice ${p.invoice_number} (payer share)`, dimensions: { ...traceRef, party: 'PAYER', debtor_type: p.debtor_type, payer_id: payer!.id } });
    }
    if (patientTotal.gt(0)) {
      lines.push({ accountId: acct.get(patientKey)!, currency: p.currency, debit: s4(patientTotal), credit: '0', facilityId: f.id, description: `Invoice ${p.invoice_number} (patient share)`, dimensions: { ...traceRef, party: 'PATIENT', patient_ref: p.patient_ref } });
    }
    for (const l of split) {
      if (l.amount.isZero()) continue;
      lines.push({
        accountId: acct.get(`REVENUE:${l.revenue_mapping_key}`)!,
        currency: p.currency,
        debit: '0',
        credit: s4(l.amount),
        facilityId: f.id,
        departmentId: l.department_code ? deptByCode.get(l.department_code) ?? null : null,
        description: `${p.invoice_number} / ${l.service_line}`,
        dimensions: { ...traceRef, source_line_id: l.line_id, service_line: l.service_line, doctor_ref: l.doctor_ref ?? null },
      });
    }
    const { journal } = await this.journals.postSystemJournal(tx, SYSTEM_ACTOR_ID, {
      companyId: company.id,
      facilityId: f.id,
      journalDate: p.invoice_date,
      description: `CliniTrack invoice ${p.invoice_number} v${ev.sourceVersion}`,
      idempotencyKey: `CLINITRACK:${ev.sourceEntityType}:${ev.sourceEntityId}:v${ev.sourceVersion}`,
      source: 'CLINITRACK',
      sourceEntityType: ev.sourceEntityType,
      sourceEntityId: ev.sourceEntityId,
      sourceVersion: ev.sourceVersion,
      sourceEventId: ev.id,
      correlationId: ev.correlationId,
      lines,
    });
    traces.push({ targetType: 'JOURNAL', targetId: journal.id });
    // Booking rate (A-FX-01): the register rate the journal used; settlements clear the items at this rate.
    const fxRate = journal.lines.find((l) => l.currency === p.currency.toUpperCase())?.fxRate.toString() ?? '1';

    const invoiceDate = new Date(p.invoice_date);
    const inv = await tx.arInvoice.create({
      data: {
        companyId: company.id,
        facilityId: f.id,
        invoiceNumber: p.invoice_number,
        sourceEntityId: ev.sourceEntityId,
        sourceVersion: ev.sourceVersion,
        invoiceDate,
        currency: p.currency,
        fxRate,
        debtorType: p.debtor_type,
        payerId: payer?.id ?? null,
        patientRef: p.patient_ref ?? null,
        memberRef: selfPay ? null : p.debtor_ref,
        encounterRef: p.encounter_ref ?? null,
        schemeCode: p.scheme_code ?? null,
        clinicalSignoffAt: p.clinical_signoff_at ? new Date(p.clinical_signoff_at) : null,
        finalizedAt: p.finalized_at ? new Date(p.finalized_at) : ev.occurredAt,
        total: s4(total),
        status: 'POSTED',
        journalId: journal.id,
      },
    });
    const payerDue = addDays(invoiceDate, payer?.creditTermsDays ?? 0);
    const created = [];
    for (const [idx, l] of split.entries()) {
      const line = await tx.arInvoiceLine.create({
        data: {
          invoiceId: inv.id, lineNo: idx + 1, sourceLineId: l.line_id, serviceLine: l.service_line, revenueKey: l.revenue_mapping_key, departmentId: l.department_code ? deptByCode.get(l.department_code) ?? null : null, amount: s4(l.amount), doctorRef: l.doctor_ref ?? null,
          serviceCode: l.service_code ?? null, quantity: l.quantity ?? null, unitPrice: l.unit_price ?? null,
        },
      });
      created.push(line);
      const base = { companyId: company.id, invoiceId: inv.id, lineId: line.id, currency: p.currency, fxRate };
      if (l.payer.gt(0)) await tx.arItem.create({ data: { ...base, party: 'PAYER', debtorType: p.debtor_type, payerId: payer!.id, amount: s4(l.payer), dueDate: payerDue } });
      if (l.patient.gt(0)) await tx.arItem.create({ data: { ...base, party: 'PATIENT', debtorType: 'PATIENT', patientRef: p.patient_ref!, amount: s4(l.patient), dueDate: invoiceDate } });
    }
    traces.push({ targetType: 'AR_INVOICE', targetId: inv.id });
    // Increment 25: billed prices against the approved tariff for the invoice date; differences are flagged the same day.
    await this.priceCheck.check(tx, { id: inv.id, companyId: company.id, facilityId: f.id, invoiceNumber: inv.invoiceNumber, invoiceDate, currency: p.currency, payerId: payer?.id ?? null, schemeCode: p.scheme_code ?? null, sourceEntityId: ev.sourceEntityId }, created);
    await this.outbox.add(tx, { aggregateType: 'ar_invoice', aggregateId: inv.id, eventType: 'fintrack.ar_invoice.posted', payload: { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, version: ev.sourceVersion, journalId: journal.id }, correlationId: ev.correlationId });
    return { traces };
  }

  /** Reverse earlier versions of an invoice, refusing when settlement, credit, write-off, transfer or claim activity exists. */
  private async supersede(tx: Tx, ev: InboxEvent, companyId: string, date: string): Promise<HandlerResult['traces']> {
    const traces: HandlerResult['traces'] = [];
    const prior = await tx.arInvoice.findMany({ where: { companyId, sourceEntityId: ev.sourceEntityId, status: { not: 'REVERSED' }, sourceVersion: { lt: ev.sourceVersion } }, include: { items: true, claims: true } });
    for (const old of prior) {
      await lockItems(tx, old.items.map((i) => i.id));
      const fresh = await tx.arItem.findMany({ where: { invoiceId: old.id } });
      const active = fresh.some((i) => !dec(i.amount).eq(itemOpen(i)));
      if (active || old.claims.length) {
        throw new NonRetryableError(`Invoice ${old.invoiceNumber} v${old.sourceVersion} already has ${old.claims.length ? 'a claim' : 'settlement or adjustments'}; send the correction as a credit note (A-AR-02)`);
      }
      await tx.arItem.updateMany({ where: { invoiceId: old.id }, data: { status: 'REVERSED' } });
      await tx.arInvoice.update({ where: { id: old.id }, data: { status: 'REVERSED' } });
      traces.push({ targetType: 'AR_INVOICE', targetId: old.id });
    }
    // Reverse every earlier posted journal for this entity (also covers versions recognised before the AR sub-ledger existed).
    const journals = await tx.journal.findMany({
      where: { companyId, source: 'CLINITRACK', sourceEntityType: ev.sourceEntityType, sourceEntityId: ev.sourceEntityId, status: 'POSTED', sourceVersion: { lt: ev.sourceVersion } },
      include: { lines: true },
    });
    for (const j of journals) {
      const rev = await this.journals.reverseInTx(tx, j, SYSTEM_ACTOR_ID, `Superseded by ${ev.sourceEntityType} ${ev.sourceEntityId} v${ev.sourceVersion}`, date);
      traces.push({ targetType: 'JOURNAL', targetId: rev.id });
    }
    return traces;
  }

  /** The live (non-reversed, latest) version of an invoice by number. */
  async currentInvoice(tx: Tx, companyId: string, invoiceNumber: string) {
    return tx.arInvoice.findFirst({ where: { companyId, invoiceNumber, status: { not: 'REVERSED' } }, orderBy: { sourceVersion: 'desc' } });
  }

  /**
   * clinitrack.invoice.credited -> reduce the named parties' items and reverse the revenue:
   *   DR Revenue (line mapping)   CR AR control (item's debtor type)
   * A credit may not exceed what is still open; refunds of settled amounts are a separate (cash) flow (A-AR-03).
   */
  async ingestCreditNote(tx: Tx, ev: InboxEvent, f: Facility, p: CliniTrackInvoiceCreditedPayload): Promise<HandlerResult> {
    const inv = await this.currentInvoice(tx, f.companyId, p.invoice_number);
    if (!inv) throw new Error(`Invoice ${p.invoice_number} not yet received; will retry`);
    const lines = await tx.arInvoiceLine.findMany({ where: { invoiceId: inv.id } });
    const byRef = new Map(lines.map((l) => [l.sourceLineId, l]));
    const items = await tx.arItem.findMany({ where: { invoiceId: inv.id, status: { not: 'REVERSED' } } });
    await lockItems(tx, items.map((i) => i.id));
    const locked = await tx.arItem.findMany({ where: { id: { in: items.map((i) => i.id) } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });

    const applied: { item: ArItem; amount: Decimal; revenueKey: string }[] = [];
    for (const cl of p.lines) {
      const line = byRef.get(cl.line_id);
      if (!line) throw new NonRetryableError(`Invoice ${p.invoice_number} has no line ${cl.line_id}`);
      for (const [party, amt] of [['PAYER', d(cl.payer_amount)], ['PATIENT', d(cl.patient_amount)]] as const) {
        let left = amt;
        if (left.lte(0)) continue;
        for (const it of locked.filter((i) => i.lineId === line.id && i.party === party)) {
          const take = Decimal.min(left, itemOpen(it).minus(sumDec(applied.filter((a) => a.item.id === it.id), (a) => a.amount)));
          if (take.lte(0)) continue;
          applied.push({ item: it, amount: take, revenueKey: line.revenueKey });
          left = left.minus(take);
        }
        if (left.gt(0)) throw new NonRetryableError(`Credit ${p.credit_number}: ${party.toLowerCase()} amount on line ${cl.line_id} exceeds the open balance by ${left.toFixed(2)}; settled amounts need a refund (A-AR-03)`);
      }
    }
    const total = sumDec(applied, (a) => a.amount);
    if (total.lte(0)) throw new NonRetryableError('Credit note total must be positive');

    const keys = [...applied.map((a) => `REVENUE:${a.revenueKey}`), ...applied.map((a) => arControlKey(a.item.debtorType))];
    const acct = await resolveAccounts(tx, f.companyId, keys);
    const dims = { invoice_number: p.invoice_number, credit_number: p.credit_number };
    const jl: LineInput[] = [];
    const byRevenue = new Map<string, Decimal>();
    const byControl = new Map<string, Decimal>();
    for (const a of applied) {
      byRevenue.set(a.revenueKey, (byRevenue.get(a.revenueKey) ?? d(0)).plus(a.amount));
      byControl.set(a.item.debtorType, (byControl.get(a.item.debtorType) ?? d(0)).plus(a.amount));
    }
    // At the invoice's booking rate: a credit note undoes part of the invoice, so no exchange difference arises.
    const rate = inv.fxRate.toString();
    for (const [k, v] of byRevenue) jl.push({ accountId: acct.get(`REVENUE:${k}`)!, currency: inv.currency, fxRate: rate, debit: s4(v), credit: '0', facilityId: inv.facilityId, description: `Credit ${p.credit_number}`, dimensions: dims });
    for (const [k, v] of byControl) jl.push({ accountId: acct.get(arControlKey(k))!, currency: inv.currency, fxRate: rate, debit: '0', credit: s4(v), facilityId: inv.facilityId, description: `Credit ${p.credit_number} on ${p.invoice_number}`, dimensions: { ...dims, debtor_type: k } });

    const { journal } = await this.journals.postSystemJournal(tx, SYSTEM_ACTOR_ID, {
      companyId: f.companyId,
      facilityId: inv.facilityId,
      journalDate: p.credit_date,
      description: `CliniTrack credit note ${p.credit_number} on ${p.invoice_number}`,
      idempotencyKey: `CLINITRACK:${ev.sourceEntityType}:${ev.sourceEntityId}:v${ev.sourceVersion}`,
      source: 'CLINITRACK',
      sourceEntityType: ev.sourceEntityType,
      sourceEntityId: ev.sourceEntityId,
      sourceVersion: ev.sourceVersion,
      sourceEventId: ev.id,
      correlationId: ev.correlationId,
      lines: jl,
    });
    const cn = await tx.arCreditNote.create({
      data: { companyId: f.companyId, invoiceId: inv.id, creditNumber: p.credit_number, creditDate: new Date(p.credit_date), reason: p.reason, total: s4(total), journalId: journal.id, sourceEntityId: ev.sourceEntityId, lines: { create: applied.map((a) => ({ itemId: a.item.id, amount: s4(a.amount) })) } },
    });
    const perItem = new Map<string, Decimal>();
    for (const a of applied) perItem.set(a.item.id, (perItem.get(a.item.id) ?? d(0)).plus(a.amount));
    for (const [id, amt] of perItem) await bumpItem(tx, id, { amountCredited: amt });
    await this.audit.record(tx, { action: 'AR_CREDIT_NOTE_POSTED', entityType: 'ar_invoice', entityId: inv.id, companyId: f.companyId, data: { creditNumber: p.credit_number, total: s4(total), journalId: journal.id } });
    return { traces: [{ targetType: 'JOURNAL', targetId: journal.id }, { targetType: 'AR_CREDIT_NOTE', targetId: cn.id }] };
  }

  // ═════════════ user actions ═════════════

  /**
   * Move a rejected payer share to the patient (or the payer's member) when the scheme rules allow it (A-AR-05):
   *   DR AR control (patients)   CR AR control (payer type)
   * Limited to the amount the payer rejected on claims and not already transferred or otherwise cleared.
   */
  async transferToPatient(user: AuthUser, itemId: string, input: { amount: string; reason: string; patientRef?: string; date?: string }) {
    return this.prisma.tx(async (tx) => {
      await lockItems(tx, [itemId]);
      const item = await tx.arItem.findUnique({ where: { id: itemId }, include: { invoice: true, claimLines: true } });
      if (!item) throw NotFound('Receivable item', itemId);
      assertScope(user, Permission.CLAIMS_MANAGE, item.companyId, item.invoice.facilityId);
      if (item.party !== 'PAYER') throw new DomainError('NOT_PAYER_ITEM', 'Only payer shares can be transferred to the patient');
      if (item.status === 'REVERSED') throw new DomainError('INVALID_STATUS', 'Item is reversed', 409);
      const amount = d(input.amount);
      if (amount.lte(0)) throw new DomainError('INVALID_AMOUNT', 'Amount must be positive');
      const rejected = sumDec(item.claimLines, (c) => dec(c.rejectedAmount));
      const transferable = Decimal.min(rejected.minus(dec(item.amountTransferred)), itemOpen(item));
      if (amount.gt(transferable)) throw new DomainError('OVER_TRANSFER', `Only ${transferable.toFixed(2)} of payer-rejected amount is open to transfer`, 409, { transferable: s4(transferable) });
      const patientRef = input.patientRef ?? item.invoice.patientRef;
      if (!patientRef) throw new DomainError('PATIENT_REQUIRED', 'The invoice has no patient reference; supply patientRef');

      const date = input.date ?? iso(new Date());
      const acct = await resolveAccounts(tx, item.companyId, [arControlKey('PATIENT'), arControlKey(item.debtorType)]);
      const dims = { invoice_number: item.invoice.invoiceNumber, ar_item_id: item.id };
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: item.companyId,
        facilityId: item.invoice.facilityId,
        journalDate: date,
        description: `Rejected payer share of ${item.invoice.invoiceNumber} transferred to patient`,
        idempotencyKey: `AR_TRANSFER:${item.id}:${s4(dec(item.amountTransferred))}:${s4(amount)}`,
        source: 'FINTRACK',
        sourceEntityType: 'ar_item',
        sourceEntityId: item.id,
        lines: [
          { accountId: acct.get(arControlKey('PATIENT'))!, currency: item.currency, fxRate: item.fxRate.toString(), debit: s4(amount), credit: '0', facilityId: item.invoice.facilityId, description: input.reason, dimensions: { ...dims, party: 'PATIENT', patient_ref: patientRef } },
          { accountId: acct.get(arControlKey(item.debtorType))!, currency: item.currency, fxRate: item.fxRate.toString(), debit: '0', credit: s4(amount), facilityId: item.invoice.facilityId, description: input.reason, dimensions: { ...dims, party: 'PAYER', payer_id: item.payerId } },
        ],
      });
      await bumpItem(tx, item.id, { amountTransferred: amount });
      const created = await tx.arItem.create({
        data: { companyId: item.companyId, invoiceId: item.invoiceId, lineId: item.lineId, party: 'PATIENT', debtorType: 'PATIENT', patientRef, currency: item.currency, fxRate: item.fxRate, amount: s4(amount), transferredFromId: item.id, dueDate: new Date(date) },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_TRANSFERRED_TO_PATIENT', entityType: 'ar_item', entityId: item.id, companyId: item.companyId, data: { amount: s4(amount), newItemId: created.id, journalId: journal.id, reason: input.reason } });
      return created;
    });
  }

  async openDispute(user: AuthUser, invoiceId: string, input: { party: 'PAYER' | 'PATIENT'; reason: string; amount: string }) {
    return this.prisma.tx(async (tx) => {
      const inv = await tx.arInvoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
      if (!inv) throw NotFound('AR invoice', invoiceId);
      assertScope(user, Permission.AR_MANAGE, inv.companyId, inv.facilityId);
      const items = inv.items.filter((i) => i.party === input.party && i.status !== 'REVERSED');
      await lockItems(tx, items.map((i) => i.id));
      const fresh = await tx.arItem.findMany({ where: { id: { in: items.map((i) => i.id) } } });
      const open = sumDec(fresh, itemOpen);
      const amount = d(input.amount);
      if (amount.lte(0) || amount.gt(open)) throw new DomainError('INVALID_AMOUNT', `Disputed amount must be between 0 and the open ${open.toFixed(2)}`);
      const dispute = await tx.arDispute.create({ data: { companyId: inv.companyId, invoiceId, party: input.party, reason: input.reason, amount: s4(amount), openedBy: user.id } });
      await tx.arItem.updateMany({ where: { id: { in: fresh.filter((i) => itemOpen(i).gt(0)).map((i) => i.id) } }, data: { controlState: 'DISPUTED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_DISPUTE_OPENED', entityType: 'ar_invoice', entityId: invoiceId, companyId: inv.companyId, data: { disputeId: dispute.id, party: input.party, amount: s4(amount), reason: input.reason } });
      return dispute;
    });
  }

  async resolveDispute(user: AuthUser, disputeId: string, resolution: string) {
    return this.prisma.tx(async (tx) => {
      const dsp = await tx.arDispute.findUnique({ where: { id: disputeId }, include: { invoice: true } });
      if (!dsp) throw NotFound('Dispute', disputeId);
      assertScope(user, Permission.AR_MANAGE, dsp.companyId, dsp.invoice.facilityId);
      if (dsp.status !== 'OPEN') throw new DomainError('INVALID_STATUS', 'Dispute is already resolved', 409);
      await tx.arDispute.update({ where: { id: disputeId }, data: { status: 'RESOLVED', resolvedBy: user.id, resolvedAt: new Date(), resolution } });
      const stillOpen = await tx.arDispute.count({ where: { invoiceId: dsp.invoiceId, party: dsp.party, status: 'OPEN' } });
      if (!stillOpen) await tx.arItem.updateMany({ where: { invoiceId: dsp.invoiceId, party: dsp.party, controlState: 'DISPUTED' }, data: { controlState: 'NONE' } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_DISPUTE_RESOLVED', entityType: 'ar_invoice', entityId: dsp.invoiceId, companyId: dsp.companyId, data: { disputeId, resolution } });
      return tx.arDispute.findUniqueOrThrow({ where: { id: disputeId } });
    });
  }

  // ═════════════ master data ═════════════

  payers(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    return this.prisma.payer.findMany({ where: { companyId }, orderBy: { name: 'asc' } });
  }

  async upsertPayer(user: AuthUser, input: { companyId: string; code: string; name: string; type: Prisma.PayerCreateInput['type']; creditTermsDays: number; submissionWindowDays?: number | null; active?: boolean }) {
    assertScope(user, Permission.AR_APPROVE, input.companyId);
    if (input.type === 'PATIENT') throw new DomainError('INVALID_PAYER_TYPE', 'Patients are not payers; self-pay invoices use the patient reference');
    return this.prisma.tx(async (tx) => {
      const data = { name: input.name, type: input.type, creditTermsDays: input.creditTermsDays, active: input.active ?? true, ...(input.submissionWindowDays !== undefined ? { submissionWindowDays: input.submissionWindowDays } : {}) };
      const p = await tx.payer.upsert({ where: { companyId_code: { companyId: input.companyId, code: input.code } }, update: data, create: { companyId: input.companyId, code: input.code, ...data } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PAYER_UPSERTED', entityType: 'payer', entityId: p.id, companyId: input.companyId, data });
      return p;
    });
  }

  // ═════════════ queries ═════════════

  async listInvoices(user: AuthUser, q: { companyId: string; payerId?: string; patientRef?: string; status?: string; search?: string; take: number; skip: number }) {
    assertScope(user, Permission.AR_READ, q.companyId);
    const where: Prisma.ArInvoiceWhereInput = {
      companyId: q.companyId,
      payerId: q.payerId,
      patientRef: q.patientRef,
      status: q.status ? (q.status as ArInvoice['status']) : { not: 'REVERSED' },
      invoiceNumber: q.search ? { contains: q.search, mode: 'insensitive' } : undefined,
    };
    const [rows, total] = await Promise.all([
      this.prisma.arInvoice.findMany({ where, include: { payer: { select: { code: true, name: true } }, items: true, claims: { select: { claimNumber: true, status: true } } }, orderBy: [{ invoiceDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }], take: q.take, skip: q.skip }),
      this.prisma.arInvoice.count({ where }),
    ]);
    if (q.patientRef) await logAccess(this.prisma, user, { companyId: q.companyId, action: 'VIEW', subjectType: 'PATIENT', subjectRef: q.patientRef, resource: 'ar.invoices', recordCount: rows.length });
    return {
      total,
      items: rows.map(({ items, ...inv }) => ({
        ...inv,
        payerShare: s4(sumDec(items.filter((i) => i.party === 'PAYER' && !i.transferredFromId), (i) => dec(i.amount))),
        patientShare: s4(sumDec(items.filter((i) => i.party === 'PATIENT' && !i.transferredFromId), (i) => dec(i.amount))),
        open: s4(sumDec(items.filter((i) => i.status !== 'REVERSED'), itemOpen)),
        disputed: items.some((i) => i.controlState === 'DISPUTED'),
      })),
    };
  }

  async getInvoice(user: AuthUser, id: string) {
    const inv = await this.prisma.arInvoice.findUnique({
      where: { id },
      include: {
        payer: true,
        lines: { orderBy: { lineNo: 'asc' } },
        items: { include: { allocations: { include: { remittance: { select: { reference: true, receivedDate: true, party: true } } } }, claimLines: { include: { claim: { select: { claimNumber: true, status: true } } } }, writeOffs: true }, orderBy: [{ createdAt: 'asc' }] },
        claims: { include: { lines: true } },
        creditNotes: { include: { lines: true } },
        disputes: { orderBy: { createdAt: 'desc' } },
      },
    });
    if (!inv) throw NotFound('AR invoice', id);
    assertScope(user, Permission.AR_READ, inv.companyId, inv.facilityId);
    const versions = await this.prisma.arInvoice.findMany({ where: { companyId: inv.companyId, sourceEntityId: inv.sourceEntityId }, select: { id: true, sourceVersion: true, status: true, total: true }, orderBy: { sourceVersion: 'asc' } });
    return { ...inv, versions, items: inv.items.map((i) => ({ ...i, open: s4(itemOpen(i)) })), open: s4(sumDec(inv.items.filter((i) => i.status !== 'REVERSED'), itemOpen)) };
  }

  async openItems(user: AuthUser, companyId: string, k: DebtorKey) {
    assertScope(user, Permission.AR_READ, companyId);
    const rows = await this.openItemsFor(this.prisma, companyId, k);
    if (k.party === 'PATIENT') await logAccess(this.prisma, user, { companyId, action: 'VIEW', subjectType: 'PATIENT', subjectRef: k.patientRef, resource: 'ar.open_items', recordCount: rows.length });
    return rows.map((i) => ({ ...i, open: s4(itemOpen(i)) }));
  }

  /** Open items for one debtor, oldest due first (used by patient payment auto-allocation and the UI). */
  openItemsFor(tx: Tx | PrismaService, companyId: string, k: DebtorKey, invoiceId?: string) {
    return tx.arItem.findMany({
      where: { companyId, party: k.party, payerId: k.party === 'PAYER' ? k.payerId! : undefined, patientRef: k.party === 'PATIENT' ? k.patientRef! : undefined, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] }, invoiceId },
      include: { invoice: { select: { invoiceNumber: true, encounterRef: true } }, line: { select: { lineNo: true, sourceLineId: true } } },
      orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  /** Ageing by debtor on days past due. Patients are grouped by pseudonymous reference. */
  async ageing(user: AuthUser, companyId: string, asOf: string, party?: 'PAYER' | 'PATIENT') {
    assertScope(user, Permission.AR_READ, companyId);
    const at = new Date(asOf);
    const items = await this.prisma.arItem.findMany({ where: { companyId, party, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] } }, include: { payer: { select: { id: true, code: true, name: true, type: true } } } });
    type Row = { key: string; party: string; debtorType: string; payer: { id: string; code: string; name: string } | null; patientRef: string | null; currency: string; disputed: Decimal; total: Decimal } & Record<(typeof AGEING_BUCKETS)[number], Decimal>;
    const rows = new Map<string, Row>();
    for (const it of items) {
      const open = itemOpen(it);
      if (open.lte(0)) continue;
      const key = it.party === 'PAYER' ? `P|${it.payerId}|${it.currency}` : `T|${it.patientRef}|${it.currency}`;
      const row = rows.get(key) ?? ({ key, party: it.party, debtorType: it.debtorType, payer: it.payer ? { id: it.payer.id, code: it.payer.code, name: it.payer.name } : null, patientRef: it.patientRef, currency: it.currency, disputed: d(0), total: d(0), ...Object.fromEntries(AGEING_BUCKETS.map((b) => [b, d(0)])) } as Row);
      const b = bucketFor(daysBetween(it.dueDate, at));
      row[b] = row[b].plus(open);
      row.total = row.total.plus(open);
      if (it.controlState === 'DISPUTED') row.disputed = row.disputed.plus(open);
      rows.set(key, row);
    }
    return [...rows.values()]
      .sort((a, b) => b.total.comparedTo(a.total))
      .map((r) => ({ ...r, ...Object.fromEntries([...AGEING_BUCKETS, 'total', 'disputed'].map((k) => [k, s4(r[k as keyof Row] as Decimal)])) }));
  }

  /** Debtor statement: charges, credits, receipts, reversals, transfers and write-offs with running balance. */
  async statement(user: AuthUser, companyId: string, k: DebtorKey, from?: string, to?: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const where: Prisma.ArItemWhereInput = { companyId, party: k.party, ...(k.party === 'PAYER' ? { payerId: k.payerId! } : { patientRef: k.patientRef! }) };
    const items = await this.prisma.arItem.findMany({
      where,
      include: { invoice: true, allocations: { include: { remittance: true } }, creditLines: { include: { creditNote: true } }, writeOffs: { where: { status: 'POSTED' } }, transfers: true },
    });
    type Entry = { date: string; type: string; reference: string; debit: Decimal; credit: Decimal };
    const entries: Entry[] = [];
    const invoiceCharges = new Map<string, Entry>();
    for (const it of items) {
      if (it.status === 'REVERSED') continue;
      const ref = it.transferredFromId ? `${it.invoice.invoiceNumber} (transfer from payer)` : it.invoice.invoiceNumber;
      const key = `${it.invoiceId}|${!!it.transferredFromId}`;
      const charge = invoiceCharges.get(key) ?? { date: iso(it.transferredFromId ? it.createdAt : it.invoice.invoiceDate), type: 'INVOICE', reference: ref, debit: d(0), credit: d(0) };
      charge.debit = charge.debit.plus(dec(it.amount));
      invoiceCharges.set(key, charge);
      for (const c of it.creditLines) entries.push({ date: iso(c.creditNote.creditDate), type: 'CREDIT_NOTE', reference: `${c.creditNote.creditNumber} / ${it.invoice.invoiceNumber}`, debit: d(0), credit: dec(c.amount) });
      for (const a of it.allocations) {
        entries.push({ date: iso(a.remittance.receivedDate), type: 'RECEIPT', reference: `${a.remittance.reference} / ${it.invoice.invoiceNumber}`, debit: d(0), credit: dec(a.amount) });
        if (a.reversedAt) entries.push({ date: iso(a.reversedAt), type: 'RECEIPT_REVERSAL', reference: `${a.remittance.reference} / ${it.invoice.invoiceNumber}`, debit: dec(a.amount), credit: d(0) });
      }
      for (const w of it.writeOffs) entries.push({ date: iso(w.decidedAt ?? w.createdAt), type: 'WRITE_OFF', reference: it.invoice.invoiceNumber, debit: d(0), credit: dec(w.amount) });
      if (dec(it.amountTransferred).gt(0)) entries.push({ date: iso(it.transfers[0]?.createdAt ?? it.createdAt), type: 'TRANSFER_TO_PATIENT', reference: it.invoice.invoiceNumber, debit: d(0), credit: dec(it.amountTransferred) });
    }
    entries.push(...invoiceCharges.values());
    const filtered = entries.filter((e) => (!from || e.date >= from) && (!to || e.date <= to)).sort((a, b) => a.date.localeCompare(b.date) || (a.type === 'INVOICE' ? -1 : 1));
    let bal = d(0);
    const lines = filtered.map((e) => {
      bal = bal.plus(e.debit).minus(e.credit);
      return { date: e.date, type: e.type, reference: e.reference, debit: s4(e.debit), credit: s4(e.credit), balance: s4(bal) };
    });
    const payer = k.party === 'PAYER' ? await this.prisma.payer.findUnique({ where: { id: k.payerId! } }) : null;
    if (k.party === 'PATIENT') await logAccess(this.prisma, user, { companyId, action: 'VIEW', subjectType: 'PATIENT', subjectRef: k.patientRef, resource: 'ar.statement', recordCount: lines.length });
    return { debtor: { party: k.party, payer: payer && { id: payer.id, code: payer.code, name: payer.name }, patientRef: k.patientRef ?? null }, lines, closingBalance: s4(bal) };
  }

  /**
   * AR control reconciliation: GL balance of each AR control / unapplied account vs the sub-ledger.
   * A non-zero difference means something reached the control account outside the sub-ledger, and needs investigating.
   */
  async reconciliation(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    return this.reconcile(companyId);
  }

  /** Same as reconciliation(), without the access check: used by the period close checklist. */
  async reconcile(companyId: string) {
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const maps = await this.prisma.accountMapping.findMany({ where: { companyId, OR: [{ mappingKey: { startsWith: 'AR_CONTROL:' } }, { mappingKey: 'AR_UNAPPLIED' }] }, include: { account: true } });
    const accountIds = [...new Set(maps.map((m) => m.accountId))];
    // Compared per currency in transaction currency: a foreign item is carried at its foreign amount on both sides.
    const gl = await this.prisma.journalLine.groupBy({ by: ['accountId', 'currency'], where: { accountId: { in: accountIds }, journal: { companyId, status: { in: ['POSTED', 'REVERSED'] } } }, _sum: { debit: true, credit: true } });
    const k = (acc: string, ccy: string) => `${acc}|${ccy}`;
    const glBal = new Map(gl.map((g) => [k(g.accountId, g.currency), dec(g._sum.debit).minus(dec(g._sum.credit))]));
    const items = await this.prisma.arItem.findMany({ where: { companyId, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] } } });
    const sub = new Map<string, Decimal>();
    const keyToAccount = new Map(maps.map((m) => [m.mappingKey, m.accountId]));
    for (const it of items) {
      const acc = keyToAccount.get(arControlKey(it.debtorType));
      if (acc) sub.set(k(acc, it.currency), (sub.get(k(acc, it.currency)) ?? d(0)).plus(itemOpen(it)));
    }
    const unappliedAcc = keyToAccount.get('AR_UNAPPLIED');
    if (unappliedAcc) {
      const rem = await this.prisma.remittance.findMany({ where: { companyId } });
      // Liability: the sub-ledger balance is shown as a negative (credit) figure to compare with the GL debit-credit.
      for (const r of rem) {
        const key = k(unappliedAcc, r.currency);
        sub.set(key, (sub.get(key) ?? d(0)).minus(dec(r.amount).minus(dec(r.amountAllocated)).minus(dec(r.amountRefunded))));
      }
    }
    const keys = new Set<string>([...accountIds.map((id) => k(id, company.baseCurrency)), ...[...glBal.keys(), ...sub.keys()].filter((key) => !(glBal.get(key) ?? d(0)).isZero() || !(sub.get(key) ?? d(0)).isZero())]);
    return [...keys].map((key) => {
      const [id, currency] = key.split('|');
      const a = maps.find((m) => m.accountId === id)!.account;
      const g = glBal.get(key) ?? d(0);
      const s = sub.get(key) ?? d(0);
      return { accountId: id, code: a.code, name: a.name, currency, glBalance: s4(g), subledgerBalance: s4(s), difference: s4(g.minus(s)), mappingKeys: maps.filter((m) => m.accountId === id).map((m) => m.mappingKey) };
    }).sort((a, b) => a.code.localeCompare(b.code) || (a.currency === company.baseCurrency ? -1 : b.currency === company.baseCurrency ? 1 : a.currency.localeCompare(b.currency)));
  }

  /** Headline numbers for the receivables overview page. */
  async summary(user: AuthUser, companyId: string, asOf: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const all = await this.ageing(user, companyId, asOf);
    // Headline figures are in base currency; foreign-currency balances are listed separately rather than added at a rate.
    const ageing = all.filter((r) => r.currency === company.baseCurrency);
    const foreign = new Map<string, Decimal>();
    for (const r of all) if (r.currency !== company.baseCurrency) foreign.set(r.currency, (foreign.get(r.currency) ?? d(0)).plus(d(r.total)));
    const byType = new Map<string, Decimal>();
    for (const r of ageing) byType.set(r.debtorType, (byType.get(r.debtorType) ?? d(0)).plus(d(r.total)));
    const claims = await this.prisma.claim.groupBy({ by: ['status'], where: { companyId, invoice: { currency: company.baseCurrency } }, _count: { _all: true }, _sum: { claimedAmount: true, approvedAmount: true, rejectedAmount: true } });
    const rem = await this.prisma.remittance.findMany({ where: { companyId, currency: company.baseCurrency, status: { not: 'ALLOCATED' } } });
    const overdue = ageing.reduce((a, r) => a.plus(d(r.total)).minus(d(r.current)), d(0));
    return {
      currency: company.baseCurrency,
      totalOpen: s4(ageing.reduce((a, r) => a.plus(d(r.total)), d(0))),
      overdue: s4(overdue),
      disputed: s4(ageing.reduce((a, r) => a.plus(d(r.disputed)), d(0))),
      unapplied: s4(sumDec(rem, (r) => dec(r.amount).minus(dec(r.amountAllocated)).minus(dec(r.amountRefunded)))),
      byDebtorType: [...byType.entries()].map(([type, amount]) => ({ type, amount: s4(amount) })).sort((a, b) => d(b.amount).comparedTo(d(a.amount))),
      buckets: AGEING_BUCKETS.map((b) => ({ bucket: b, amount: s4(ageing.reduce((a, r) => a.plus(d(r[b])), d(0))) })),
      claims: claims.map((c) => ({ status: c.status, count: c._count._all, claimed: s4(dec(c._sum.claimedAmount)), approved: s4(dec(c._sum.approvedAmount)), rejected: s4(dec(c._sum.rejectedAmount)) })),
      otherCurrencies: [...foreign.entries()].map(([currency, open]) => ({ currency, open: s4(open) })).sort((a, b) => a.currency.localeCompare(b.currency)),
    };
  }
}
