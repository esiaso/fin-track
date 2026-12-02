import { Injectable } from '@nestjs/common';
import { CollectionActivityType, DebtorType, Prisma, PromiseToPay } from '@prisma/client';
import { d, Decimal, DEFAULT_CREDIT_SETTINGS, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService } from '../ledger/journals.service';
import { DomainError, NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { arControlKey, assertApprovalLimit, bumpItem, daysBetween, dec, iso, itemOpen, lockItems, resolveAccounts, s4, sumDec } from './ar-common';
import { AGEING_BUCKETS, AgeingBucket, bucketFor } from './remittance-matching';
import { DebtorKey } from './receivables.service';

/** Default ECL matrix used when a company has not configured its own (A-AR-06, needs finance sign-off). */
export const DEFAULT_PROVISION_RATES: Record<'PAYER' | 'PATIENT', Record<AgeingBucket, string>> = {
  PAYER: { current: '0', d1_30: '0.01', d31_60: '0.02', d61_90: '0.05', d91_180: '0.15', d180_plus: '0.40' },
  PATIENT: { current: '0.02', d1_30: '0.05', d31_60: '0.15', d61_90: '0.30', d91_180: '0.60', d180_plus: '1' },
};

const debtorWhere = (k: DebtorKey): Prisma.ArItemWhereInput => (k.party === 'PAYER' ? { party: 'PAYER', payerId: k.payerId! } : { party: 'PATIENT', patientRef: k.patientRef! });

/**
 * Collections: worklist, promises to pay, contact log, write-offs (maker-checker against the allowance) and the
 * expected-credit-loss provision run (matrix by debtor type and ageing bucket, maker-checker, posts only the delta).
 */
@Injectable()
export class CollectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
  ) {}

  // ───────────── worklist ─────────────

  /** Debtors with overdue balances, prioritised by overdue amount, with dispute, promise and last-contact context. */
  async worklist(user: AuthUser, companyId: string, asOf: string) {
    assertScope(user, Permission.AR_READ, companyId);
    await this.evaluatePromisesInternal(companyId, asOf);
    const at = new Date(asOf);
    const items = await this.prisma.arItem.findMany({ where: { companyId, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] } }, include: { payer: { select: { id: true, code: true, name: true } } } });
    type Row = { party: 'PAYER' | 'PATIENT'; payer: { id: string; code: string; name: string } | null; patientRef: string | null; debtorType: string; open: Decimal; overdue: Decimal; disputed: Decimal; oldestDays: number };
    const rows = new Map<string, Row>();
    for (const it of items) {
      const open = itemOpen(it);
      if (open.lte(0)) continue;
      const key = it.party === 'PAYER' ? `P|${it.payerId}` : `T|${it.patientRef}`;
      const r = rows.get(key) ?? { party: it.party, payer: it.payer, patientRef: it.patientRef, debtorType: it.debtorType, open: d(0), overdue: d(0), disputed: d(0), oldestDays: 0 };
      const days = daysBetween(it.dueDate, at);
      r.open = r.open.plus(open);
      if (it.controlState === 'DISPUTED') r.disputed = r.disputed.plus(open);
      else if (days > 0) r.overdue = r.overdue.plus(open);
      r.oldestDays = Math.max(r.oldestDays, days);
      rows.set(key, r);
    }
    const promises = await this.prisma.promiseToPay.findMany({ where: { companyId, status: 'OPEN' }, orderBy: { promisedDate: 'asc' } });
    const acts = await this.prisma.collectionActivity.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' } });
    const k = (x: { party: string; payerId?: string | null; patientRef?: string | null }) => (x.party === 'PAYER' ? `P|${x.payerId}` : `T|${x.patientRef}`);
    return [...rows.entries()]
      .filter(([, r]) => r.overdue.gt(0) || r.disputed.gt(0))
      .map(([key, r]) => {
        const promise = promises.find((p) => k(p) === key);
        const last = acts.find((a) => k(a) === key);
        return {
          ...r,
          open: s4(r.open),
          overdue: s4(r.overdue),
          disputed: s4(r.disputed),
          bucket: bucketFor(r.oldestDays),
          promise: promise ? { id: promise.id, amount: promise.amount, promisedDate: promise.promisedDate, collected: promise.collected } : null,
          lastActivity: last ? { type: last.type, note: last.note, at: last.createdAt, nextActionDate: last.nextActionDate } : null,
        };
      })
      .sort((a, b) => d(b.overdue).comparedTo(d(a.overdue)));
  }

  // ───────────── contact log & promises ─────────────

  async logActivity(user: AuthUser, input: { companyId: string; party: 'PAYER' | 'PATIENT'; payerId?: string; patientRef?: string; type: CollectionActivityType; note: string; nextActionDate?: string }) {
    assertScope(user, Permission.AR_MANAGE, input.companyId);
    this.assertDebtor(input);
    return this.prisma.collectionActivity.create({
      data: { companyId: input.companyId, party: input.party, payerId: input.payerId ?? null, patientRef: input.patientRef ?? null, type: input.type, note: input.note, nextActionDate: input.nextActionDate ? new Date(input.nextActionDate) : null, createdBy: user.id },
    });
  }

  activities(user: AuthUser, companyId: string, k?: Partial<DebtorKey>) {
    assertScope(user, Permission.AR_READ, companyId);
    return this.prisma.collectionActivity.findMany({ where: { companyId, payerId: k?.payerId, patientRef: k?.patientRef }, orderBy: { createdAt: 'desc' }, take: 200 });
  }

  private assertDebtor(x: { party: string; payerId?: string; patientRef?: string }) {
    if (x.party === 'PAYER' ? !x.payerId : !x.patientRef) throw new DomainError('DEBTOR_REQUIRED', x.party === 'PAYER' ? 'payerId is required' : 'patientRef is required');
  }

  async createPromise(user: AuthUser, input: { companyId: string; party: 'PAYER' | 'PATIENT'; payerId?: string; patientRef?: string; amount: string; promisedDate: string; note?: string }) {
    assertScope(user, Permission.AR_MANAGE, input.companyId);
    this.assertDebtor(input);
    const k: DebtorKey = { party: input.party, payerId: input.payerId, patientRef: input.patientRef };
    const open = sumDec(await this.prisma.arItem.findMany({ where: { companyId: input.companyId, ...debtorWhere(k), status: { in: ['POSTED', 'PARTIALLY_SETTLED'] } } }), itemOpen);
    const amount = d(input.amount);
    if (amount.lte(0) || amount.gt(open)) throw new DomainError('INVALID_AMOUNT', `Promise must be between 0 and the debtor's open balance ${open.toFixed(2)}`);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: input.companyId } });
    return this.prisma.tx(async (tx) => {
      const p = await tx.promiseToPay.create({ data: { companyId: input.companyId, party: input.party, payerId: input.payerId ?? null, patientRef: input.patientRef ?? null, amount: s4(amount), currency: company.baseCurrency, promisedDate: new Date(input.promisedDate), note: input.note, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PROMISE_CREATED', entityType: 'ar_promise', entityId: p.id, companyId: input.companyId, data: { amount: s4(amount), promisedDate: input.promisedDate } });
      return p;
    });
  }

  async cancelPromise(user: AuthUser, id: string, reason: string) {
    const p = await this.prisma.promiseToPay.findUnique({ where: { id } });
    if (!p) throw NotFound('Promise', id);
    assertScope(user, Permission.AR_MANAGE, p.companyId);
    if (p.status !== 'OPEN') throw new DomainError('INVALID_STATUS', `Promise is ${p.status}`, 409);
    return this.prisma.tx(async (tx) => {
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PROMISE_CANCELLED', entityType: 'ar_promise', entityId: id, companyId: p.companyId, data: { reason } });
      return tx.promiseToPay.update({ where: { id }, data: { status: 'CANCELLED', note: reason } });
    });
  }

  async promises(user: AuthUser, companyId: string, asOf: string, status?: string) {
    assertScope(user, Permission.AR_READ, companyId);
    await this.evaluatePromisesInternal(companyId, asOf);
    const rows = await this.prisma.promiseToPay.findMany({ where: { companyId, status: status as PromiseToPay['status'] | undefined }, orderBy: [{ promisedDate: 'asc' }] });
    const payers = new Map((await this.prisma.payer.findMany({ where: { companyId }, select: { id: true, code: true, name: true } })).map((p) => [p.id, p]));
    return rows.map((r) => ({ ...r, payer: r.payerId ? payers.get(r.payerId) ?? null : null }));
  }

  /**
   * A promise is KEPT once cash allocated to that debtor since the promise was made reaches the promised amount,
   * and BROKEN if the promised date passes first. Evaluated on read and by the hourly worker sweep.
   */
  async evaluatePromisesInternal(companyId: string, asOf: string) {
    const open = await this.prisma.promiseToPay.findMany({ where: { companyId, status: 'OPEN' } });
    const at = new Date(asOf);
    for (const p of open) {
      const allocs = await this.prisma.arAllocation.findMany({
        where: { reversedAt: null, createdAt: { gte: p.createdAt }, item: { companyId, ...debtorWhere({ party: p.party, payerId: p.payerId, patientRef: p.patientRef }) } },
      });
      const collected = sumDec(allocs, (a) => dec(a.amount));
      const status = collected.gte(dec(p.amount)) ? 'KEPT' : at > p.promisedDate ? 'BROKEN' : 'OPEN';
      if (status !== 'OPEN' || !collected.eq(dec(p.collected))) {
        await this.prisma.promiseToPay.update({ where: { id: p.id }, data: { status, collected: s4(collected), evaluatedAt: new Date() } });
      }
    }
  }

  // ───────────── write-offs ─────────────

  async requestWriteOff(user: AuthUser, itemId: string, amount: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      await lockItems(tx, [itemId]);
      const it = await tx.arItem.findUnique({ where: { id: itemId }, include: { invoice: true, writeOffs: { where: { status: { in: ['REQUESTED', 'FIRST_APPROVED'] } } } } });
      if (!it) throw NotFound('Receivable item', itemId);
      assertScope(user, Permission.AR_MANAGE, it.companyId, it.invoice.facilityId);
      if (it.controlState === 'DISPUTED') throw new DomainError('DISPUTED', 'Resolve the dispute before writing off', 409);
      const pending = sumDec(it.writeOffs, (w) => dec(w.amount));
      const avail = itemOpen(it).minus(pending);
      const amt = d(amount);
      if (amt.lte(0) || amt.gt(avail)) throw new DomainError('INVALID_AMOUNT', `Write-off must be between 0 and ${avail.toFixed(2)} (open less pending requests)`, 409);
      const w = await tx.arWriteOff.create({ data: { companyId: it.companyId, itemId, amount: s4(amt), reason, requestedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_WRITE_OFF_REQUESTED', entityType: 'ar_write_off', entityId: w.id, companyId: it.companyId, data: { itemId, amount: s4(amt), reason } });
      return w;
    });
  }

  /**
   * Approve and post: DR Allowance for doubtful debts / CR AR control. Approver must differ from requester. A write-off
   * above the company's second-approval amount (base currency, C6) is approved twice by two different people; it
   * posts on the second approval.
   */
  async decideWriteOff(user: AuthUser, id: string, approve: boolean, note: string) {
    return this.prisma.tx(async (tx) => {
      const w0 = await tx.arWriteOff.findUnique({ where: { id } });
      if (!w0) throw NotFound('Write-off', id);
      await lockItems(tx, [w0.itemId]);
      const w = await tx.arWriteOff.findUniqueOrThrow({ where: { id }, include: { item: { include: { invoice: true } } } });
      assertScope(user, Permission.AR_APPROVE, w.companyId, w.item.invoice.facilityId);
      if (w.status !== 'REQUESTED' && w.status !== 'FIRST_APPROVED') throw new DomainError('INVALID_STATUS', `Write-off is ${w.status}`, 409);
      if (w.requestedBy === user.id) throw new DomainError('SOD_VIOLATION', 'The requester cannot approve their own write-off', 403);
      if (w.status === 'FIRST_APPROVED' && w.firstApprovedBy === user.id) throw new DomainError('SOD_VIOLATION', 'A large write-off needs a second approver other than the first', 403);
      if (!approve) {
        await this.audit.record(tx, { actorId: user.id, action: 'AR_WRITE_OFF_REJECTED', entityType: 'ar_write_off', entityId: id, companyId: w.companyId, data: { note } });
        return tx.arWriteOff.update({ where: { id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note } });
      }
      const amt = dec(w.amount);
      if (w.status === 'REQUESTED') {
        const settings = await tx.creditSettingsRow.findUnique({ where: { companyId: w.companyId } });
        const threshold = settings ? dec(settings.writeOffSecondApprovalAbove) : d(DEFAULT_CREDIT_SETTINGS.writeOffSecondApprovalAbove);
        const inBase = amt.times(dec(w.item.fxRate));
        if (inBase.gt(threshold)) {
          await this.audit.record(tx, { actorId: user.id, action: 'AR_WRITE_OFF_FIRST_APPROVED', entityType: 'ar_write_off', entityId: id, companyId: w.companyId, data: { amount: s4(amt), threshold: s4(threshold), note } });
          return tx.arWriteOff.update({ where: { id }, data: { status: 'FIRST_APPROVED', firstApprovedBy: user.id, firstApprovedAt: new Date(), firstApprovalNote: note } });
        }
      }
      await assertApprovalLimit(tx, user, w.companyId, 'AR_WRITE_OFF', amt);
      if (w.item.controlState === 'DISPUTED') throw new DomainError('DISPUTED', 'Item went into dispute; resolve it first', 409);
      if (amt.gt(itemOpen(w.item))) throw new DomainError('OVER_ALLOCATION', `Only ${itemOpen(w.item).toFixed(2)} is still open`, 409);
      const acct = await resolveAccounts(tx, w.companyId, ['AR_ALLOWANCE', arControlKey(w.item.debtorType)]);
      const dims = { invoice_number: w.item.invoice.invoiceNumber, ar_item_id: w.itemId, write_off_id: id };
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: w.companyId,
        facilityId: w.item.invoice.facilityId,
        journalDate: iso(new Date()),
        description: `Write-off ${w.item.invoice.invoiceNumber}: ${w.reason}`,
        idempotencyKey: `AR_WRITE_OFF:${id}`,
        source: 'FINTRACK',
        sourceEntityType: 'ar_write_off',
        sourceEntityId: id,
        lines: [
          { accountId: acct.get('AR_ALLOWANCE')!, currency: w.item.currency, fxRate: w.item.fxRate.toString(), debit: s4(amt), credit: '0', facilityId: w.item.invoice.facilityId, description: w.reason, dimensions: dims },
          { accountId: acct.get(arControlKey(w.item.debtorType))!, currency: w.item.currency, fxRate: w.item.fxRate.toString(), debit: '0', credit: s4(amt), facilityId: w.item.invoice.facilityId, description: w.reason, dimensions: dims },
        ],
      });
      await bumpItem(tx, w.itemId, { amountWrittenOff: amt });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_WRITE_OFF_POSTED', entityType: 'ar_write_off', entityId: id, companyId: w.companyId, data: { amount: s4(amt), journalId: journal.id, note } });
      return tx.arWriteOff.update({ where: { id }, data: { status: 'POSTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note, journalId: journal.id } });
    });
  }

  async writeOffs(user: AuthUser, companyId: string, status?: string) {
    assertScope(user, Permission.AR_READ, companyId);
    return this.prisma.arWriteOff.findMany({
      where: { companyId, status: status as 'REQUESTED' | 'FIRST_APPROVED' | 'POSTED' | 'REJECTED' | undefined },
      include: { item: { include: { invoice: { select: { id: true, invoiceNumber: true } }, payer: { select: { code: true, name: true } } } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  // ───────────── provisions ─────────────

  private async rates(tx: Tx | PrismaService, companyId: string) {
    const rows = await tx.provisionRate.findMany({ where: { companyId } });
    return (type: DebtorType, bucket: AgeingBucket) => {
      const r = rows.find((x) => x.debtorType === type && x.bucket === bucket);
      return r ? dec(r.rate) : d(DEFAULT_PROVISION_RATES[type === 'PATIENT' ? 'PATIENT' : 'PAYER'][bucket]);
    };
  }

  /** Current GL balance of the allowance (credit balance, as a positive number). */
  private async allowanceBalance(tx: Tx | PrismaService, companyId: string): Promise<Decimal> {
    const acct = await resolveAccounts(tx as Tx, companyId, ['AR_ALLOWANCE']);
    const g = await tx.journalLine.aggregate({ where: { accountId: acct.get('AR_ALLOWANCE')!, journal: { companyId, status: { in: ['POSTED', 'REVERSED'] } } }, _sum: { debit: true, credit: true } });
    return dec(g._sum.credit).minus(dec(g._sum.debit));
  }

  /** Compute the required allowance from the matrix (DRAFT). Disputed items are provided for like any other. */
  async createProvisionRun(user: AuthUser, companyId: string, asOf: string) {
    assertScope(user, Permission.AR_MANAGE, companyId);
    return this.prisma.tx(async (tx) => {
      const rate = await this.rates(tx, companyId);
      const items = await tx.arItem.findMany({ where: { companyId, status: { in: ['POSTED', 'PARTIALLY_SETTLED'] }, invoice: { invoiceDate: { lte: new Date(asOf) } } } });
      const at = new Date(asOf);
      const cells = new Map<string, { debtorType: DebtorType; bucket: AgeingBucket; exposure: Decimal; rate: Decimal }>();
      for (const it of items) {
        const open = itemOpen(it);
        if (open.lte(0)) continue;
        const bucket = bucketFor(daysBetween(it.dueDate, at));
        const key = `${it.debtorType}|${bucket}`;
        const c = cells.get(key) ?? { debtorType: it.debtorType, bucket, exposure: d(0), rate: rate(it.debtorType, bucket) };
        c.exposure = c.exposure.plus(open);
        cells.set(key, c);
      }
      const details = [...cells.values()]
        .sort((a, b) => a.debtorType.localeCompare(b.debtorType) || AGEING_BUCKETS.indexOf(a.bucket) - AGEING_BUCKETS.indexOf(b.bucket))
        .map((c) => ({ debtorType: c.debtorType, bucket: c.bucket, exposure: s4(c.exposure), rate: c.rate.toFixed(6), provision: s4(c.exposure.mul(c.rate)) }));
      const required = sumDec(details, (x) => d(x.provision));
      const existing = await this.allowanceBalance(tx, companyId);
      const run = await tx.provisionRun.create({ data: { companyId, asOfDate: at, required: s4(required), existing: s4(existing), delta: s4(required.minus(existing)), details, createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PROVISION_RUN_CREATED', entityType: 'ar_provision_run', entityId: run.id, companyId, data: { required: s4(required), existing: s4(existing) } });
      return run;
    });
  }

  /**
   * Approve (checker != maker) and post the movement needed to bring the allowance to the required level:
   *   increase: DR Bad and doubtful debts / CR Allowance; release: the reverse.
   * The existing balance is re-read at approval so write-offs posted in between are taken into account.
   */
  async approveProvisionRun(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      await tx.$queryRaw`SELECT id FROM ar_provision_runs WHERE id = ${id}::uuid FOR UPDATE`;
      const run = await tx.provisionRun.findUnique({ where: { id } });
      if (!run) throw NotFound('Provision run', id);
      assertScope(user, Permission.AR_APPROVE, run.companyId);
      if (run.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
      if (run.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot approve the provision run', 403);
      const existing = await this.allowanceBalance(tx, run.companyId);
      const delta = dec(run.required).minus(existing);
      let journalId: string | null = null;
      if (!delta.isZero()) {
        await assertApprovalLimit(tx, user, run.companyId, 'AR_PROVISION', delta.abs());
        const acct = await resolveAccounts(tx, run.companyId, ['AR_ALLOWANCE', 'BAD_DEBT_EXPENSE']);
        const company = await tx.company.findUniqueOrThrow({ where: { id: run.companyId } });
        const up = delta.gt(0);
        const amt = s4(delta.abs());
        const dims = { provision_run_id: id, as_of: iso(run.asOfDate) };
        const { journal } = await this.journals.postSystemJournal(tx, user.id, {
          companyId: run.companyId,
          journalDate: iso(run.asOfDate),
          description: `Doubtful debt provision as at ${iso(run.asOfDate)} (${up ? 'increase' : 'release'})`,
          idempotencyKey: `AR_PROVISION:${id}`,
          source: 'FINTRACK',
          sourceEntityType: 'ar_provision_run',
          sourceEntityId: id,
          lines: [
            { accountId: acct.get('BAD_DEBT_EXPENSE')!, currency: company.baseCurrency, debit: up ? amt : '0', credit: up ? '0' : amt, description: 'Provision movement', dimensions: dims },
            { accountId: acct.get('AR_ALLOWANCE')!, currency: company.baseCurrency, debit: up ? '0' : amt, credit: up ? amt : '0', description: 'Provision movement', dimensions: dims },
          ],
        });
        journalId = journal.id;
      }
      await this.audit.record(tx, { actorId: user.id, action: 'AR_PROVISION_POSTED', entityType: 'ar_provision_run', entityId: id, companyId: run.companyId, data: { required: run.required.toString(), existing: s4(existing), delta: s4(delta), journalId } });
      return tx.provisionRun.update({ where: { id }, data: { status: 'POSTED', existing: s4(existing), delta: s4(delta), approvedBy: user.id, approvedAt: new Date(), journalId } });
    });
  }

  async cancelProvisionRun(user: AuthUser, id: string) {
    const run = await this.prisma.provisionRun.findUnique({ where: { id } });
    if (!run) throw NotFound('Provision run', id);
    assertScope(user, Permission.AR_MANAGE, run.companyId);
    if (run.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Run is ${run.status}`, 409);
    return this.prisma.provisionRun.update({ where: { id }, data: { status: 'CANCELLED' } });
  }

  async provisionRuns(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    return this.prisma.provisionRun.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }

  async provisionRates(user: AuthUser, companyId: string) {
    assertScope(user, Permission.AR_READ, companyId);
    const rate = await this.rates(this.prisma, companyId);
    const types: DebtorType[] = ['SHA', 'PRIVATE_INSURER', 'CORPORATE', 'GOVERNMENT', 'DONOR', 'STAFF', 'PATIENT'];
    return types.map((t) => ({ debtorType: t, ...Object.fromEntries(AGEING_BUCKETS.map((b) => [b, rate(t, b).toFixed(4)])) }));
  }
}
