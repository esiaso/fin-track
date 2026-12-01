import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../outbox/outbox.service';
import { JournalsService } from '../ledger/journals.service';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { PAYROLL_NET, POSTED_STATES, assertApprovalLimit, daysBetween, dec, iso, lineOpen, liabilityOpen, lockRows, refreshBatchStatus, resolveAccounts, s4, sumDec } from './payroll-common';

export const STATUTORY_BUCKETS = ['notDue', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
type Bucket = (typeof STATUTORY_BUCKETS)[number];
const bucket = (days: number): Bucket => (days <= 0 ? 'notDue' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus');

export interface RemittanceInput {
  companyId: string;
  creditorId: string;
  /** Creditor's payment reference (e.g. KRA payment registration number); unique per creditor. */
  reference: string;
  payDate: string;
  /** Defaults to everything open on the selected liabilities. */
  amount?: string;
  /** Defaults to all open liabilities of the creditor, oldest due first. */
  liabilityIds?: string[];
  method?: 'BANK_TRANSFER' | 'MPESA' | 'CHEQUE';
  bankMappingKey?: string;
}

/**
 * Statutory and third-party remittances (PAYE, NSSF, SHIF, housing levy, SACCO ...):
 * DRAFT (amount scheduled against liabilities) -> APPROVED (checker != preparer) -> PAID (DR liability / CR bank)
 * or FAILED (schedule released; a PAID remittance that bounces is reversed). Never more than what is owed.
 */
@Injectable()
export class PayrollRemittancesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly journals: JournalsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  private async scheduled(tx: Tx | PrismaService, ids: string[]) {
    const rows = await tx.liabilityAllocation.groupBy({ by: ['liabilityId'], where: { liabilityId: { in: ids }, kind: 'PAYMENT', applied: false, reversedAt: null }, _sum: { amount: true } });
    return new Map(rows.map((r) => [r.liabilityId, dec(r._sum.amount)]));
  }

  async create(user: AuthUser, input: RemittanceInput) {
    assertScope(user, Permission.PAYROLL_MANAGE, input.companyId);
    try {
      return await this.prisma.tx(async (tx) => {
        const cred = await tx.payrollCreditor.findUnique({ where: { id: input.creditorId } });
        if (!cred || cred.companyId !== input.companyId) throw NotFound('Payroll creditor', input.creditorId);
        const candidates = await tx.payrollLiability.findMany({
          where: { companyId: input.companyId, creditorId: cred.id, reversedAt: null, amount: { gt: 0 }, ...(input.liabilityIds?.length ? { id: { in: input.liabilityIds } } : {}) },
          select: { id: true },
        });
        if (input.liabilityIds?.length && candidates.length !== new Set(input.liabilityIds).size) throw new DomainError('NOT_FOUND', 'Some liabilities were not found for this creditor', 404);
        await lockRows(tx, 'pr_liabilities', candidates.map((c) => c.id));
        const liabs = await tx.payrollLiability.findMany({ where: { id: { in: candidates.map((c) => c.id) } }, orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }] });
        const sched = await this.scheduled(tx, liabs.map((l) => l.id));
        const avail = liabs.map((l) => ({ l, open: liabilityOpen(l).minus(sched.get(l.id) ?? d(0)) })).filter((x) => x.open.gt(0));
        const totalOpen = sumDec(avail, (x) => x.open);
        const amount = input.amount ? d(input.amount) : totalOpen;
        if (amount.lte(0)) throw new DomainError('NOTHING_OWED', `Nothing is open for ${cred.code}`, 409);
        if (amount.gt(totalOpen)) throw new DomainError('OVER_ALLOCATION', `${amount.toFixed(2)} exceeds what is owed to ${cred.code} (${totalOpen.toFixed(2)} open and not already scheduled)`, 409, { open: s4(totalOpen) });
        const rem = await tx.payrollRemittance.create({
          data: { companyId: input.companyId, creditorId: cred.id, reference: input.reference, payDate: new Date(input.payDate), currency: liabs[0] ? await this.currencyOf(tx, liabs[0].batchId) : 'KES', amount: s4(amount), method: input.method ?? 'BANK_TRANSFER', bankMappingKey: input.bankMappingKey ?? 'BANK:DEFAULT', createdBy: user.id },
        });
        let left = amount;
        for (const { l, open } of avail) {
          if (left.lte(0)) break;
          const x = Decimal.min(open, left);
          await tx.liabilityAllocation.create({ data: { liabilityId: l.id, kind: 'PAYMENT', remittanceId: rem.id, amount: s4(x) } });
          left = left.minus(x);
        }
        await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_REMITTANCE_CREATED', entityType: 'pr_remittance', entityId: rem.id, companyId: input.companyId, data: { creditor: cred.code, amount: s4(amount), reference: input.reference } });
        return this.load(tx, rem.id);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE_REMITTANCE', `Reference ${input.reference} already used for this creditor`, 409);
      throw e;
    }
  }

  private async currencyOf(tx: Tx, batchId: string) {
    return (await tx.payrollBatch.findUniqueOrThrow({ where: { id: batchId }, select: { currency: true } })).currency;
  }

  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r = await this.lock(tx, id);
      assertScope(user, Permission.PAYROLL_APPROVE, r.companyId);
      if (r.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Remittance is ${r.status}`, 409);
      if (r.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot approve their own remittance', 403);
      await assertApprovalLimit(tx, user, r.companyId, 'PAYROLL_REMITTANCE', dec(r.amount));
      await tx.payrollRemittance.update({ where: { id }, data: { status: 'APPROVED', approvedBy: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_REMITTANCE_APPROVED', entityType: 'pr_remittance', entityId: id, companyId: r.companyId });
      return this.load(tx, id);
    });
  }

  async cancel(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r = await this.lock(tx, id);
      assertScope(user, Permission.PAYROLL_MANAGE, r.companyId);
      if (!['DRAFT', 'APPROVED'].includes(r.status)) throw new DomainError('INVALID_STATUS', `Remittance is ${r.status}`, 409);
      await tx.liabilityAllocation.updateMany({ where: { remittanceId: id, reversedAt: null }, data: { reversedAt: new Date() } });
      await tx.payrollRemittance.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_REMITTANCE_CANCELLED', entityType: 'pr_remittance', entityId: id, companyId: r.companyId });
      return this.load(tx, id);
    });
  }

  /** Bank result. Idempotent for a repeated status. */
  async recordResult(user: AuthUser, id: string, res: { status: 'PAID' | 'FAILED'; bankReference?: string; reason?: string; valueDate?: string }) {
    return this.prisma.tx(async (tx) => {
      const r = await this.lock(tx, id);
      assertScope(user, Permission.PAYROLL_PAY_EXECUTE, r.companyId);
      if (r.status === res.status) return this.load(tx, id);
      if (r.createdBy === user.id) throw new DomainError('SOD_VIOLATION', 'The preparer cannot execute their own remittance', 403);
      const allocs = await tx.liabilityAllocation.findMany({ where: { remittanceId: id, reversedAt: null }, include: { liability: true } });
      await lockRows(tx, 'pr_liabilities', allocs.map((a) => a.liabilityId));
      const cred = await tx.payrollCreditor.findUniqueOrThrow({ where: { id: r.creditorId } });

      if (r.status === 'APPROVED' && res.status === 'PAID') {
        const acct = await resolveAccounts(tx, r.companyId, [cred.mappingKey, r.bankMappingKey]);
        const dims = { creditor: cred.code, remittance_ref: r.reference, bank_reference: res.bankReference ?? null };
        const { journal } = await this.journals.postSystemJournal(tx, user.id, {
          companyId: r.companyId,
          journalDate: res.valueDate ?? iso(r.payDate),
          description: `${cred.name} remittance ${r.reference}`,
          idempotencyKey: `PAYROLL_REMIT:${r.id}`,
          source: 'FINTRACK',
          sourceEntityType: 'pr_remittance',
          sourceEntityId: r.id,
          lines: [
            { accountId: acct.get(cred.mappingKey)!, currency: r.currency, debit: s4(dec(r.amount)), credit: '0', description: `${cred.code} ${allocs.map((a) => a.liability.periodCode).filter((v, i, x) => x.indexOf(v) === i).join(', ')}`, dimensions: dims },
            { accountId: acct.get(r.bankMappingKey)!, currency: r.currency, debit: '0', credit: s4(dec(r.amount)), description: `${cred.code} ${r.reference}`, dimensions: dims },
          ],
        });
        for (const a of allocs) {
          const fresh = await tx.payrollLiability.findUniqueOrThrow({ where: { id: a.liabilityId } });
          if (dec(a.amount).gt(liabilityOpen(fresh))) throw new DomainError('OVER_ALLOCATION', `Liability ${fresh.periodCode} no longer has ${dec(a.amount).toFixed(2)} open`, 409);
          await tx.payrollLiability.update({ where: { id: a.liabilityId }, data: { settled: { increment: a.amount } } });
          await tx.liabilityAllocation.update({ where: { id: a.id }, data: { applied: true } });
        }
        await tx.payrollRemittance.update({ where: { id }, data: { status: 'PAID', bankReference: res.bankReference ?? null, journalId: journal.id, failureReason: null } });
        await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_REMITTANCE_PAID', entityType: 'pr_remittance', entityId: id, companyId: r.companyId, data: { journalId: journal.id } });
        await this.outbox.add(tx, { aggregateType: 'pr_remittance', aggregateId: id, eventType: 'fintrack.payroll_remittance.paid', payload: { creditor: cred.code, reference: r.reference, amount: s4(dec(r.amount)) } });
      } else if (r.status === 'APPROVED' && res.status === 'FAILED') {
        await tx.liabilityAllocation.updateMany({ where: { remittanceId: id, reversedAt: null }, data: { reversedAt: new Date() } });
        await tx.payrollRemittance.update({ where: { id }, data: { status: 'FAILED', failureReason: res.reason ?? 'Rejected by bank' } });
        await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_REMITTANCE_FAILED', entityType: 'pr_remittance', entityId: id, companyId: r.companyId, data: { reason: res.reason } });
      } else if (r.status === 'PAID' && res.status === 'FAILED') {
        const j = await tx.journal.findUniqueOrThrow({ where: { id: r.journalId! }, include: { lines: true } });
        await this.journals.reverseInTx(tx, j, user.id, `Remittance returned: ${res.reason ?? 'returned by bank'}`, res.valueDate);
        for (const a of allocs) {
          await tx.payrollLiability.update({ where: { id: a.liabilityId }, data: { settled: { decrement: a.amount } } });
          await tx.liabilityAllocation.update({ where: { id: a.id }, data: { reversedAt: new Date() } });
        }
        await tx.payrollRemittance.update({ where: { id }, data: { status: 'FAILED', failureReason: res.reason ?? 'Returned by bank' } });
        await this.audit.record(tx, { actorId: user.id, action: 'PAYROLL_REMITTANCE_RETURNED', entityType: 'pr_remittance', entityId: id, companyId: r.companyId, data: { reason: res.reason } });
      } else {
        throw new DomainError('INVALID_STATUS', `Cannot move remittance from ${r.status} to ${res.status}`, 409);
      }
      for (const b of new Set(allocs.map((a) => a.liability.batchId))) await refreshBatchStatus(tx, b);
      return this.load(tx, id);
    });
  }

  private async lock(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM pr_remittances WHERE id = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw NotFound('Payroll remittance', id);
    return tx.payrollRemittance.findUniqueOrThrow({ where: { id } });
  }

  load(tx: Tx | PrismaService, id: string) {
    return tx.payrollRemittance.findUniqueOrThrow({ where: { id }, include: { creditor: true, allocations: { include: { liability: { select: { id: true, periodCode: true, dueDate: true, amount: true, batchId: true } } } } } });
  }

  async get(user: AuthUser, id: string) {
    const r = await this.load(this.prisma, id).catch(() => null);
    if (!r) throw NotFound('Payroll remittance', id);
    assertScope(user, Permission.PAYROLL_READ, r.companyId);
    return r;
  }

  list(user: AuthUser, companyId: string, creditorId?: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    return this.prisma.payrollRemittance.findMany({ where: { companyId, ...(creditorId ? { creditorId } : {}) }, include: { creditor: { select: { code: true, name: true, kind: true } } }, orderBy: { createdAt: 'desc' }, take: 200 });
  }

  // ═════════════ reports ═════════════

  /** Open liabilities by creditor and period, with what is scheduled on unpaid remittances. */
  async liabilities(user: AuthUser, companyId: string, opts: { creditorId?: string; openOnly?: boolean; asOf: string }) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    const rows = await this.prisma.payrollLiability.findMany({
      where: { companyId, reversedAt: null, ...(opts.creditorId ? { creditorId: opts.creditorId } : {}) },
      include: { creditor: { select: { code: true, name: true, kind: true } }, batch: { select: { batchRef: true, batchType: true } } },
      orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
    });
    const sched = await this.scheduled(this.prisma, rows.map((r) => r.id));
    const asOf = new Date(opts.asOf);
    return rows
      .map((r) => {
        const open = liabilityOpen(r);
        return { ...r, open: s4(open), scheduled: s4(sched.get(r.id) ?? d(0)), daysOverdue: open.gt(0) ? Math.max(0, daysBetween(r.dueDate, asOf)) : 0 };
      })
      .filter((r) => !opts.openOnly || !d(r.open).isZero());
  }

  /** Payroll liability schedule: one row per creditor (accrued, remitted, offset, open, overdue, next due). */
  async schedule(user: AuthUser, companyId: string, asOf: string) {
    const rows = await this.liabilities(user, companyId, { asOf });
    const creditors = await this.prisma.payrollCreditor.findMany({ where: { companyId }, orderBy: [{ kind: 'asc' }, { code: 'asc' }] });
    const offsets = await this.prisma.liabilityAllocation.groupBy({ by: ['liabilityId'], where: { liability: { companyId }, kind: 'ADJUSTMENT', reversedAt: null }, _sum: { amount: true } });
    const offsetBy = new Map(offsets.map((o) => [o.liabilityId, dec(o._sum.amount)]));
    const asOfD = new Date(asOf);
    return creditors.map((c) => {
      const mine = rows.filter((r) => r.creditorId === c.id);
      const pos = mine.filter((r) => dec(r.amount).gt(0));
      const accrued = sumDec(mine, (r) => dec(r.amount));
      const offset = sumDec(pos, (r) => offsetBy.get(r.id) ?? d(0));
      const settledPos = sumDec(pos, (r) => dec(r.settled));
      const open = sumDec(mine, (r) => d(r.open));
      const overdue = sumDec(mine.filter((r) => r.dueDate < asOfD), (r) => d(r.open));
      const next = pos.filter((r) => d(r.open).gt(0)).sort((a, b) => +a.dueDate - +b.dueDate)[0];
      return { creditorId: c.id, code: c.code, name: c.name, kind: c.kind, accrued: s4(accrued), remitted: s4(settledPos.minus(offset)), offset: s4(offset), open: s4(open), overdue: s4(overdue), scheduled: s4(sumDec(mine, (r) => d(r.scheduled))), nextDue: next ? iso(next.dueDate) : null };
    });
  }

  /** Statutory remittance ageing: open amounts by days past the due date. */
  async ageing(user: AuthUser, companyId: string, asOf: string) {
    const rows = await this.liabilities(user, companyId, { asOf, openOnly: true });
    const by = new Map<string, Record<Bucket | 'total', Decimal> & { code: string; name: string; kind: string }>();
    for (const r of rows) {
      const cur = by.get(r.creditorId) ?? { code: r.creditor.code, name: r.creditor.name, kind: r.creditor.kind, total: d(0), notDue: d(0), d1_30: d(0), d31_60: d(0), d61_90: d(0), d90_plus: d(0) };
      const b = bucket(daysBetween(r.dueDate, new Date(asOf)));
      cur[b] = cur[b].plus(d(r.open));
      cur.total = cur.total.plus(d(r.open));
      by.set(r.creditorId, cur);
    }
    return [...by].map(([creditorId, v]) => ({ creditorId, code: v.code, name: v.name, kind: v.kind, total: s4(v.total), ...Object.fromEntries(STATUTORY_BUCKETS.map((k) => [k, s4(v[k])])) })).sort((a, b) => a.code.localeCompare(b.code));
  }

  /** GL vs payroll sub-ledger for net salaries payable and every creditor liability account. */
  async reconciliation(user: AuthUser, companyId: string) {
    assertScope(user, Permission.PAYROLL_READ, companyId);
    return this.reconcile(companyId);
  }

  /** Same as reconciliation(), without the access check: used by the period close checklist. */
  async reconcile(companyId: string) {
    const creditors = await this.prisma.payrollCreditor.findMany({ where: { companyId } });
    const keys = [PAYROLL_NET, ...new Set(creditors.map((c) => c.mappingKey))];
    const maps = await this.prisma.accountMapping.findMany({ where: { companyId, mappingKey: { in: keys } }, include: { account: true } });
    const accountIds = [...new Set(maps.map((m) => m.accountId))];
    const gl = await this.prisma.journalLine.groupBy({ by: ['accountId'], where: { accountId: { in: accountIds }, journal: { companyId, status: { in: ['POSTED', 'REVERSED'] } } }, _sum: { debit: true, credit: true } });
    // Liabilities: show credit balances as positive.
    const glBal = new Map(gl.map((g) => [g.accountId, dec(g._sum.credit).minus(dec(g._sum.debit))]));
    const sub = new Map<string, Decimal>();
    const keyAcc = new Map(maps.map((m) => [m.mappingKey, m.accountId]));
    const netAcc = keyAcc.get(PAYROLL_NET);
    if (netAcc) {
      const lines = await this.prisma.payrollLine.findMany({ where: { batch: { companyId, status: { in: [...POSTED_STATES] } } }, select: { netPay: true, paidAmount: true } });
      sub.set(netAcc, sumDec(lines, (l) => lineOpen(l)));
    }
    const liabs = await this.prisma.payrollLiability.findMany({ where: { companyId, reversedAt: null }, select: { creditorId: true, amount: true, settled: true } });
    const credKey = new Map(creditors.map((c) => [c.id, c.mappingKey]));
    for (const l of liabs) {
      const acc = keyAcc.get(credKey.get(l.creditorId)!);
      if (acc) sub.set(acc, (sub.get(acc) ?? d(0)).plus(liabilityOpen(l)));
    }
    return accountIds
      .map((id) => {
        const a = maps.find((m) => m.accountId === id)!.account;
        const g = glBal.get(id) ?? d(0);
        const s = sub.get(id) ?? d(0);
        return { accountId: id, code: a.code, name: a.name, glBalance: s4(g), subledgerBalance: s4(s), difference: s4(g.minus(s)), mappingKeys: maps.filter((m) => m.accountId === id).map((m) => m.mappingKey) };
      })
      .sort((a, b) => a.code.localeCompare(b.code));
  }

  /** Headline numbers for the payroll overview. */
  async summary(user: AuthUser, companyId: string, asOf: string) {
    const [schedule, recon] = await Promise.all([this.schedule(user, companyId, asOf), this.reconciliation(user, companyId)]);
    const [awaiting, lines, runs, lastPeriod] = await Promise.all([
      this.prisma.payrollBatch.count({ where: { companyId, status: 'VALIDATED' } }),
      this.prisma.payrollLine.findMany({ where: { batch: { companyId, status: { in: [...POSTED_STATES] } }, status: { in: ['UNPAID', 'PARTIALLY_PAID'] } }, select: { netPay: true, paidAmount: true, items: { where: { status: 'FAILED' }, select: { id: true } } } }),
      this.prisma.payRun.count({ where: { companyId, status: { in: ['DRAFT', 'APPROVED', 'EXECUTING'] } } }),
      this.prisma.payrollBatch.findFirst({ where: { companyId, status: { notIn: ['SUPERSEDED', 'REVERSED'] } }, orderBy: { periodCode: 'desc' }, select: { periodCode: true } }),
    ]);
    const statutory = schedule.filter((s) => s.kind === 'STATUTORY');
    return {
      openNetPay: s4(sumDec(lines, (l) => lineOpen(l))),
      employeesOwed: lines.length,
      failedPayments: lines.filter((l) => l.items.length > 0).length,
      openStatutory: s4(sumDec(statutory, (s) => d(s.open))),
      overdueStatutory: s4(sumDec(statutory, (s) => d(s.overdue))),
      openThirdParty: s4(sumDec(schedule.filter((s) => s.kind === 'THIRD_PARTY'), (s) => d(s.open))),
      batchesAwaitingApproval: awaiting,
      activePayRuns: runs,
      latestPeriod: lastPeriod?.periodCode ?? null,
      reconciliationDifferences: recon.filter((r) => !d(r.difference).isZero()).length,
    };
  }
}
