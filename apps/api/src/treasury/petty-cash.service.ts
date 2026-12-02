import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission, ROLE_PERMISSIONS } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService } from '../ledger/journals.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { Conflict, DomainError, NotFound } from '../common/errors';
import { dec, iso, nextDocNo, resolveAccounts, s4 } from '../cash/cash-common';
import { RulesService } from './rules.service';

const today = () => iso(new Date());
const SOD = (what: string) => new DomainError('SOD_VIOLATION', `The person who prepared the ${what} cannot approve or reject it`, 403);

/**
 * Petty cash (imprest): a float per facility held by a custodian, up to the rules-table limit. Funding posts DR petty
 * cash / CR bank. Vouchers are paid out of the box (above the approval threshold only once another person approves);
 * replenishment, prepared by one person and approved by another, posts DR each voucher's expense / CR bank and
 * restores the float. A count sheet compares the cash in the box with the imprest less vouchers not yet replenished.
 */
@Injectable()
export class PettyCashService {
  constructor(private readonly prisma: PrismaService, private readonly journals: JournalsService, private readonly audit: AuditService, private readonly rules: RulesService) {}

  private async lockFloat(tx: Tx, id: string) {
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM pc_floats WHERE id = ${id}::uuid FOR UPDATE`;
    if (!row) throw NotFound('Petty cash float', id);
    return tx.pettyCashFloat.findUniqueOrThrow({ where: { id } });
  }

  /** Cash that should be in the box, and what can still be paid out. */
  private async position(db: Tx | PrismaService, f: { id: string; imprest: unknown }) {
    const groups = await db.pettyCashVoucher.groupBy({ by: ['status'], where: { floatId: f.id, status: { in: ['APPROVED', 'PENDING'] } }, _sum: { amount: true }, _count: true });
    const sum = (s: string) => dec(groups.find((g) => g.status === s)?._sum.amount ?? 0);
    const paidOut = sum('APPROVED');
    const pending = sum('PENDING');
    const imprest = dec(f.imprest as string);
    return { imprest, paidOut, pending, inBox: imprest.minus(paidOut), available: imprest.minus(paidOut).minus(pending), pendingCount: groups.find((g) => g.status === 'PENDING')?._count ?? 0 };
  }

  private async account(tx: Tx | PrismaService, companyId: string, id: string, type: 'ASSET' | 'EXPENSE') {
    const a = await tx.account.findUnique({ where: { id } });
    if (!a || a.companyId !== companyId) throw NotFound('Account', id);
    if (a.type !== type || !a.isPostable || !a.active) throw new DomainError('VALIDATION', `${a.code} ${a.name} must be an active, postable ${type.toLowerCase()} account`, 422);
    if (type === 'EXPENSE' && a.controlType !== 'NONE') throw new DomainError('VALIDATION', `${a.code} is a control account`, 422);
    return a;
  }

  // ───────────── floats ─────────────

  /** People who may hold a float at a facility: active users with cash:manage for the company or that facility. */
  async custodians(user: AuthUser, companyId: string, facilityId?: string) {
    assertScope(user, Permission.CASH_MANAGE, companyId, facilityId ?? null);
    const roles = Object.entries(ROLE_PERMISSIONS).filter(([, ps]) => ps.includes(Permission.CASH_MANAGE)).map(([r]) => r);
    const rows = await this.prisma.roleAssignment.findMany({
      where: { role: { in: roles }, user: { active: true }, OR: [{ companyId: null }, { companyId, facilityId: null }, ...(facilityId ? [{ companyId, facilityId }] : [])] },
      include: { user: { select: { id: true, displayName: true, email: true } } },
    });
    const out = new Map(rows.map((r) => [r.user.id, r.user]));
    return [...out.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  async createFloat(user: AuthUser, x: { companyId: string; facilityId: string; code: string; name: string; custodianId: string; imprest: string; accountId: string; bankMappingKey?: string }) {
    assertScope(user, Permission.CASH_MANAGE, x.companyId, x.facilityId);
    const fac = await this.prisma.facility.findUnique({ where: { id: x.facilityId } });
    if (!fac || fac.companyId !== x.companyId) throw NotFound('Facility', x.facilityId);
    const custodian = await this.prisma.user.findUnique({ where: { id: x.custodianId } });
    if (!custodian || !custodian.active) throw NotFound('Custodian', x.custodianId);
    await this.account(this.prisma, x.companyId, x.accountId, 'ASSET');
    const max = await this.rules.value(this.prisma, x.companyId, 'PETTY_FLOAT_MAX', x.facilityId);
    if (d(x.imprest).lte(0) || d(x.imprest).gt(max)) throw new DomainError('OVER_LIMIT', `A float at ${fac.code} can be at most ${max.toFixed(2)} (rules table)`, 422);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: x.companyId }, select: { baseCurrency: true } });
    return this.prisma.tx(async (tx) => {
      if (await tx.pettyCashFloat.count({ where: { companyId: x.companyId, code: x.code } })) throw Conflict('DUPLICATE', `Float ${x.code} already exists`);
      const f = await tx.pettyCashFloat.create({ data: { companyId: x.companyId, facilityId: x.facilityId, code: x.code, name: x.name, custodianId: x.custodianId, imprest: x.imprest, currency: company.baseCurrency, accountId: x.accountId, bankMappingKey: x.bankMappingKey ?? 'BANK:DEFAULT', createdBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'PETTY_FLOAT_PROPOSED', entityType: 'pc_float', entityId: f.id, companyId: x.companyId, data: { code: x.code, imprest: x.imprest, custodianId: x.custodianId } });
      return f;
    });
  }

  async decideFloat(user: AuthUser, id: string, approve: boolean, note?: string) {
    return this.prisma.tx(async (tx) => {
      const f = await this.lockFloat(tx, id);
      assertScope(user, Permission.CASH_APPROVE, f.companyId, f.facilityId);
      if (f.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This float is ${f.status.toLowerCase()}`);
      if (f.createdBy === user.id) throw SOD('float');
      if (!approve) {
        if (!note || note.trim().length < 3) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
        await this.audit.record(tx, { actorId: user.id, action: 'PETTY_FLOAT_REJECTED', entityType: 'pc_float', entityId: id, companyId: f.companyId, data: { note } });
        return tx.pettyCashFloat.update({ where: { id }, data: { status: 'REJECTED', approvedBy: user.id, approvedAt: new Date(), decisionNote: note } });
      }
      const acct = await resolveAccounts(tx, f.companyId, [f.bankMappingKey]);
      const dims = { petty_cash_float: f.code };
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: f.companyId, facilityId: f.facilityId, journalDate: today(), description: `Petty cash float ${f.code} funded`, idempotencyKey: `PETTY_FUND:${f.id}`,
        source: 'FINTRACK', sourceEntityType: 'pc_float', sourceEntityId: f.id,
        lines: [
          { accountId: f.accountId, currency: f.currency, debit: s4(dec(f.imprest)), credit: '0', facilityId: f.facilityId, description: `Imprest ${f.name}`, dimensions: dims },
          { accountId: acct.get(f.bankMappingKey)!, currency: f.currency, debit: '0', credit: s4(dec(f.imprest)), facilityId: f.facilityId, description: `Cash to petty cash ${f.code}`, dimensions: dims },
        ],
      });
      await this.audit.record(tx, { actorId: user.id, action: 'PETTY_FLOAT_APPROVED', entityType: 'pc_float', entityId: id, companyId: f.companyId, data: { imprest: s4(dec(f.imprest)), journalId: journal.id, note: note ?? null } });
      return tx.pettyCashFloat.update({ where: { id }, data: { status: 'ACTIVE', approvedBy: user.id, approvedAt: new Date(), decisionNote: note ?? null, fundingJournalId: journal.id } });
    });
  }

  async floats(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rows = await this.prisma.pettyCashFloat.findMany({ where: { companyId }, orderBy: { code: 'asc' }, include: { counts: { orderBy: { countedAt: 'desc' }, take: 1 } } });
    const [facs, users] = await Promise.all([
      this.prisma.facility.findMany({ where: { companyId }, select: { id: true, code: true, name: true } }),
      this.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.custodianId) } }, select: { id: true, displayName: true } }),
    ]);
    const fm = new Map(facs.map((f) => [f.id, f]));
    const um = new Map(users.map((u) => [u.id, u.displayName]));
    return Promise.all(rows.map(async (f) => {
      const p = await this.position(this.prisma, f);
      const last = f.counts[0];
      return {
        id: f.id, code: f.code, name: f.name, status: f.status, currency: f.currency, facility: fm.get(f.facilityId) ?? null, custodianId: f.custodianId, custodianName: um.get(f.custodianId) ?? null,
        imprest: s4(p.imprest), paidOut: s4(p.paidOut), pending: s4(p.pending), inBox: s4(p.inBox), available: s4(p.available), pendingVouchers: p.pendingCount,
        lastCount: last ? { countedAt: last.countedAt, counted: s4(dec(last.counted)), difference: s4(dec(last.difference)) } : null,
      };
    }));
  }

  async float(user: AuthUser, id: string) {
    const f = await this.prisma.pettyCashFloat.findUnique({ where: { id }, include: { vouchers: { orderBy: { createdAt: 'desc' }, take: 200 }, replenishments: { orderBy: { createdAt: 'desc' } }, counts: { orderBy: { countedAt: 'desc' }, take: 50 } } });
    if (!f) throw NotFound('Petty cash float', id);
    assertScope(user, Permission.CASH_READ, f.companyId, f.facilityId);
    const p = await this.position(this.prisma, f);
    const ids = [f.custodianId, f.createdBy, f.approvedBy, ...f.vouchers.flatMap((v) => [v.createdBy, v.approvedBy]), ...f.replenishments.flatMap((r) => [r.createdBy, r.decidedBy]), ...f.counts.map((c) => c.countedBy)].filter((x): x is string => !!x);
    const [users, accounts, facility, rules] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, displayName: true } }),
      this.prisma.account.findMany({ where: { id: { in: [f.accountId, ...f.vouchers.map((v) => v.accountId)] } }, select: { id: true, code: true, name: true } }),
      this.prisma.facility.findUniqueOrThrow({ where: { id: f.facilityId }, select: { id: true, code: true, name: true } }),
      Promise.all(['PETTY_VOUCHER_MAX', 'PETTY_VOUCHER_APPROVAL_ABOVE'].map((k) => this.rules.value(this.prisma, f.companyId, k, f.facilityId))),
    ]);
    const un = new Map(users.map((u) => [u.id, u.displayName]));
    const an = new Map(accounts.map((a) => [a.id, a]));
    const name = (x: string | null) => (x ? un.get(x) ?? null : null);
    return {
      ...f, imprest: s4(dec(f.imprest)), facility, account: an.get(f.accountId) ?? null, custodianName: name(f.custodianId), createdByName: name(f.createdBy), approvedByName: name(f.approvedBy),
      position: { imprest: s4(p.imprest), paidOut: s4(p.paidOut), pending: s4(p.pending), inBox: s4(p.inBox), available: s4(p.available) },
      limits: { voucherMax: s4(rules[0]), approvalAbove: s4(rules[1]) },
      vouchers: f.vouchers.map((v) => ({ ...v, voucherDate: iso(v.voucherDate), amount: s4(dec(v.amount)), account: an.get(v.accountId) ?? null, createdByName: name(v.createdBy), approvedByName: name(v.approvedBy) })),
      replenishments: f.replenishments.map((r) => ({ ...r, total: s4(dec(r.total)), createdByName: name(r.createdBy), decidedByName: name(r.decidedBy) })),
      counts: f.counts.map((c) => ({ ...c, counted: s4(dec(c.counted)), expected: s4(dec(c.expected)), difference: s4(dec(c.difference)), countedByName: name(c.countedBy) })),
    };
  }

  // ───────────── vouchers ─────────────

  async createVoucher(user: AuthUser, floatId: string, x: { voucherDate: string; payee: string; description: string; accountId: string; amount: string }) {
    return this.prisma.tx(async (tx) => {
      const f = await this.lockFloat(tx, floatId);
      assertScope(user, Permission.CASH_MANAGE, f.companyId, f.facilityId);
      if (f.status !== 'ACTIVE') throw Conflict('INVALID_STATUS', `This float is ${f.status.toLowerCase()}`);
      if (f.custodianId !== user.id) throw new DomainError('FORBIDDEN', 'Only the float’s custodian can pay out vouchers', 403);
      if (x.voucherDate > today()) throw new DomainError('VALIDATION', 'A voucher cannot be dated in the future', 422);
      await this.account(tx, f.companyId, x.accountId, 'EXPENSE');
      const amount = d(x.amount);
      const [max, approvalAbove] = await Promise.all([this.rules.value(tx, f.companyId, 'PETTY_VOUCHER_MAX', f.facilityId), this.rules.value(tx, f.companyId, 'PETTY_VOUCHER_APPROVAL_ABOVE', f.facilityId)]);
      if (amount.lte(0)) throw new DomainError('VALIDATION', 'The amount must be above zero', 422);
      if (amount.gt(max)) throw new DomainError('OVER_LIMIT', `A single voucher can be at most ${max.toFixed(2)} (rules table); pay larger amounts by payment run`, 422);
      const p = await this.position(tx, f);
      if (amount.gt(p.available)) throw new DomainError('INSUFFICIENT_FLOAT', `Only ${p.available.toFixed(2)} is left in the float; replenish it first`, 422);
      const needsApproval = amount.gt(approvalAbove);
      const voucherNo = await nextDocNo(tx, f.companyId, 'PETTY_VOUCHER', 'PCV');
      const v = await tx.pettyCashVoucher.create({
        data: { floatId, companyId: f.companyId, voucherNo, voucherDate: new Date(x.voucherDate), payee: x.payee, description: x.description, accountId: x.accountId, amount: s4(amount), status: needsApproval ? 'PENDING' : 'APPROVED', createdBy: user.id, approvedAt: needsApproval ? null : new Date(), decisionNote: needsApproval ? null : `Within the ${approvalAbove.toFixed(2)} custodian limit` },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'PETTY_VOUCHER_RECORDED', entityType: 'pc_voucher', entityId: v.id, companyId: f.companyId, data: { voucherNo, float: f.code, amount: s4(amount), needsApproval } });
      return v;
    });
  }

  async decideVoucher(user: AuthUser, id: string, approve: boolean, note?: string) {
    const head = await this.prisma.pettyCashVoucher.findUnique({ where: { id } });
    if (!head) throw NotFound('Voucher', id);
    return this.prisma.tx(async (tx) => {
      const f = await this.lockFloat(tx, head.floatId);
      assertScope(user, Permission.CASH_APPROVE, f.companyId, f.facilityId);
      const v = await tx.pettyCashVoucher.findUniqueOrThrow({ where: { id } });
      if (v.status !== 'PENDING') throw Conflict('INVALID_STATUS', `This voucher is ${v.status.toLowerCase()}`);
      if (v.createdBy === user.id) throw SOD('voucher');
      if (!approve && (!note || note.trim().length < 3)) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
      await this.audit.record(tx, { actorId: user.id, action: approve ? 'PETTY_VOUCHER_APPROVED' : 'PETTY_VOUCHER_REJECTED', entityType: 'pc_voucher', entityId: id, companyId: f.companyId, data: { voucherNo: v.voucherNo, amount: s4(dec(v.amount)), note: note ?? null } });
      return tx.pettyCashVoucher.update({ where: { id }, data: { status: approve ? 'APPROVED' : 'REJECTED', approvedBy: user.id, approvedAt: new Date(), decisionNote: note ?? null } });
    });
  }

  // ───────────── replenishment ─────────────

  async prepareReplenishment(user: AuthUser, floatId: string) {
    return this.prisma.tx(async (tx) => {
      const f = await this.lockFloat(tx, floatId);
      assertScope(user, Permission.CASH_MANAGE, f.companyId, f.facilityId);
      if (f.status !== 'ACTIVE') throw Conflict('INVALID_STATUS', `This float is ${f.status.toLowerCase()}`);
      if (await tx.pettyCashReplenishment.count({ where: { floatId, status: 'DRAFT' } })) throw Conflict('REPLENISHMENT_PENDING', 'A replenishment for this float is already waiting for approval');
      const vouchers = await tx.pettyCashVoucher.findMany({ where: { floatId, status: 'APPROVED', replenishmentId: null } });
      if (!vouchers.length) throw new DomainError('NOTHING_TO_REPLENISH', 'No paid vouchers are waiting to be replenished', 422);
      const total = vouchers.reduce((s, v) => s.plus(dec(v.amount)), d(0));
      const replenishmentNo = await nextDocNo(tx, f.companyId, 'PETTY_REPLENISHMENT', 'PCR');
      const r = await tx.pettyCashReplenishment.create({ data: { floatId, companyId: f.companyId, replenishmentNo, total: s4(total), createdBy: user.id } });
      await tx.pettyCashVoucher.updateMany({ where: { id: { in: vouchers.map((v) => v.id) } }, data: { replenishmentId: r.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'PETTY_REPLENISHMENT_PREPARED', entityType: 'pc_replenishment', entityId: r.id, companyId: f.companyId, data: { replenishmentNo, float: f.code, vouchers: vouchers.length, total: s4(total) } });
      return r;
    });
  }

  async decideReplenishment(user: AuthUser, id: string, approve: boolean, note?: string) {
    const head = await this.prisma.pettyCashReplenishment.findUnique({ where: { id } });
    if (!head) throw NotFound('Replenishment', id);
    return this.prisma.tx(async (tx) => {
      const f = await this.lockFloat(tx, head.floatId);
      assertScope(user, Permission.CASH_APPROVE, f.companyId, f.facilityId);
      const r = await tx.pettyCashReplenishment.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'DRAFT') throw Conflict('INVALID_STATUS', `This replenishment is ${r.status.toLowerCase()}`);
      if (r.createdBy === user.id) throw SOD('replenishment');
      const vouchers = await tx.pettyCashVoucher.findMany({ where: { replenishmentId: id } });
      if (!approve) {
        if (!note || note.trim().length < 3) throw new DomainError('VALIDATION', 'Give a reason for rejecting', 422);
        await tx.pettyCashVoucher.updateMany({ where: { replenishmentId: id }, data: { replenishmentId: null } });
        await this.audit.record(tx, { actorId: user.id, action: 'PETTY_REPLENISHMENT_REJECTED', entityType: 'pc_replenishment', entityId: id, companyId: f.companyId, data: { note } });
        return tx.pettyCashReplenishment.update({ where: { id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note } });
      }
      const byAccount = new Map<string, Decimal>();
      for (const v of vouchers) byAccount.set(v.accountId, (byAccount.get(v.accountId) ?? d(0)).plus(dec(v.amount)));
      const total = vouchers.reduce((s, v) => s.plus(dec(v.amount)), d(0));
      const acct = await resolveAccounts(tx, f.companyId, [f.bankMappingKey]);
      const dims = { petty_cash_float: f.code, replenishment: r.replenishmentNo };
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: f.companyId, facilityId: f.facilityId, journalDate: today(), description: `Petty cash replenishment ${r.replenishmentNo} (${f.code})`, idempotencyKey: `PETTY_REPLENISH:${r.id}`,
        source: 'FINTRACK', sourceEntityType: 'pc_replenishment', sourceEntityId: r.id,
        lines: [
          ...[...byAccount.entries()].map(([accountId, amt]) => ({ accountId, currency: f.currency, debit: s4(amt), credit: '0', facilityId: f.facilityId, description: `Petty cash vouchers ${f.code}`, dimensions: dims })),
          { accountId: acct.get(f.bankMappingKey)!, currency: f.currency, debit: '0', credit: s4(total), facilityId: f.facilityId, description: `Replenish petty cash ${f.code}`, dimensions: dims },
        ],
      });
      await tx.pettyCashVoucher.updateMany({ where: { replenishmentId: id }, data: { status: 'REPLENISHED' } });
      await this.audit.record(tx, { actorId: user.id, action: 'PETTY_REPLENISHMENT_POSTED', entityType: 'pc_replenishment', entityId: id, companyId: f.companyId, data: { total: s4(total), journalId: journal.id, note: note ?? null } });
      return tx.pettyCashReplenishment.update({ where: { id }, data: { status: 'POSTED', decidedBy: user.id, decidedAt: new Date(), decisionNote: note ?? null, journalId: journal.id } });
    });
  }

  // ───────────── count sheet ─────────────

  async count(user: AuthUser, floatId: string, x: { denominations: Record<string, number>; witnessName?: string; note?: string }) {
    return this.prisma.tx(async (tx) => {
      const f = await this.lockFloat(tx, floatId);
      assertScope(user, Permission.CASH_MANAGE, f.companyId, f.facilityId);
      if (f.status !== 'ACTIVE') throw Conflict('INVALID_STATUS', `This float is ${f.status.toLowerCase()}`);
      const entries = Object.entries(x.denominations ?? {});
      if (!entries.length) throw new DomainError('VALIDATION', 'Enter the count by note and coin', 422);
      let counted = d(0);
      for (const [face, qty] of entries) {
        if (!/^\d+(\.\d{1,2})?$/.test(face) || d(face).lte(0) || !Number.isInteger(qty) || qty < 0) throw new DomainError('VALIDATION', `Check the count for ${face}`, 422);
        counted = counted.plus(d(face).times(qty));
      }
      const p = await this.position(tx, f);
      const difference = counted.minus(p.inBox);
      if (!difference.isZero() && (!x.note || x.note.trim().length < 3)) throw new DomainError('VALIDATION', `The count is ${difference.gt(0) ? 'over' : 'short'} by ${difference.abs().toFixed(2)}; explain the difference`, 422);
      const c = await tx.pettyCashCount.create({ data: { floatId, companyId: f.companyId, countedBy: user.id, witnessName: x.witnessName ?? null, denominations: x.denominations, counted: s4(counted), expected: s4(p.inBox), difference: s4(difference), note: x.note ?? null } });
      await this.audit.record(tx, { actorId: user.id, action: difference.isZero() ? 'PETTY_CASH_COUNTED' : 'PETTY_CASH_COUNT_DIFFERENCE', entityType: 'pc_float', entityId: floatId, companyId: f.companyId, data: { float: f.code, counted: s4(counted), expected: s4(p.inBox), difference: s4(difference), note: x.note ?? null } });
      return c;
    });
  }
}
