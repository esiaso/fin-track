import { Injectable } from '@nestjs/common';
import { AccountType, CashFlowClass, ControlAccountType, NormalBalance } from '@prisma/client';
import { Permission, REVENUE_SERVICE_TYPES } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { Conflict, DomainError, NotFound } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';

@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    return this.prisma.account.findMany({ where: { companyId }, orderBy: { code: 'asc' } });
  }

  async create(
    user: AuthUser,
    input: { companyId: string; code: string; name: string; type: AccountType; controlType?: ControlAccountType; parentId?: string; isPostable?: boolean; currency?: string },
  ) {
    assertScope(user, Permission.ACCOUNT_MANAGE, input.companyId);
    const normalBalance: NormalBalance = input.type === 'ASSET' || input.type === 'EXPENSE' ? 'DEBIT' : 'CREDIT';
    return this.prisma.tx(async (tx) => {
      const exists = await tx.account.findUnique({ where: { companyId_code: { companyId: input.companyId, code: input.code } } });
      if (exists) throw Conflict('DUPLICATE_ACCOUNT', `Account ${input.code} already exists`);
      const a = await tx.account.create({ data: { ...input, normalBalance, currency: input.currency?.toUpperCase() } });
      await this.audit.record(tx, { actorId: user.id, action: 'ACCOUNT_CREATED', entityType: 'account', entityId: a.id, companyId: a.companyId, data: { code: a.code } });
      return a;
    });
  }

  /** Set (or clear, with null) the section an account appears in on the cash flow statement. */
  async setCashFlowClass(user: AuthUser, id: string, cashFlowClass: CashFlowClass | null) {
    const a = await this.prisma.account.findUnique({ where: { id } });
    if (!a) throw NotFound('Account', id);
    assertScope(user, Permission.ACCOUNT_MANAGE, a.companyId);
    if (cashFlowClass && (a.type === 'REVENUE' || a.type === 'EXPENSE')) throw new DomainError('VALIDATION', 'Revenue and expense accounts are always in the surplus', 422);
    return this.prisma.tx(async (tx) => {
      const out = await tx.account.update({ where: { id }, data: { cashFlowClass } });
      await this.audit.record(tx, { actorId: user.id, action: 'ACCOUNT_CASH_FLOW_CLASS_SET', entityType: 'account', entityId: id, companyId: a.companyId, data: { code: a.code, before: a.cashFlowClass, after: cashFlowClass } });
      return out;
    });
  }

  /** Every service type CliniTrack bills (and any other mapped), its revenue account, and the invoices held up without one. */
  async revenueMappings(user: AuthUser, companyId: string) {
    assertScope(user, Permission.LEDGER_READ, companyId);
    const [maps, facilities] = await Promise.all([
      this.prisma.accountMapping.findMany({ where: { companyId, mappingKey: { startsWith: 'REVENUE:' } }, include: { account: { select: { id: true, code: true, name: true } } }, orderBy: { mappingKey: 'asc' } }),
      this.prisma.facility.findMany({ where: { companyId }, select: { externalId: true } }),
    ]);
    const stuck = await this.prisma.inboxEvent.findMany({
      where: { facilityExtId: { in: facilities.map((f) => f.externalId) }, status: { in: ['FAILED', 'DEAD_LETTER'] }, eventType: 'clinitrack.invoice.finalized', lastError: { contains: 'REVENUE:' } },
      select: { lastError: true },
    });
    const missing = stuck.map((e) => new Set([...(e.lastError ?? '').matchAll(/REVENUE:([A-Z0-9_]+)/g)].map((m) => m[1])));
    const byKey = new Map(maps.map((m) => [m.mappingKey.slice('REVENUE:'.length), m.account]));
    const keys = [...new Set([...Object.keys(REVENUE_SERVICE_TYPES), ...byKey.keys(), ...missing.flatMap((s) => [...s])])];
    return keys.map((key) => ({ key, label: REVENUE_SERVICE_TYPES[key] ?? key, account: byKey.get(key) ?? null, waiting: missing.filter((s) => s.has(key)).length }));
  }

  /** Point a service type at a revenue account. Journals already posted keep the account they used. */
  async setRevenueMapping(user: AuthUser, input: { companyId: string; key: string; accountId: string }) {
    assertScope(user, Permission.ACCOUNT_MANAGE, input.companyId);
    const mappingKey = `REVENUE:${input.key}`;
    return this.prisma.tx(async (tx) => {
      const account = await tx.account.findUnique({ where: { id: input.accountId } });
      if (!account || account.companyId !== input.companyId) throw NotFound('Account', input.accountId);
      if (account.type !== 'REVENUE' || !account.isPostable || !account.active) throw new DomainError('VALIDATION', `Account ${account.code} is not an active revenue account that can be posted to`, 422);
      const where = { companyId_mappingKey: { companyId: input.companyId, mappingKey } };
      const before = await tx.accountMapping.findUnique({ where, include: { account: { select: { code: true } } } });
      const m = await tx.accountMapping.upsert({ where, create: { companyId: input.companyId, mappingKey, accountId: account.id }, update: { accountId: account.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'REVENUE_MAPPING_SET', entityType: 'account_mapping', entityId: m.id, companyId: input.companyId, data: { mappingKey, before: before?.account.code ?? null, after: account.code } });
      return { key: input.key, account: { id: account.id, code: account.code, name: account.name } };
    });
  }

  companies(only?: string[]) {
    return this.prisma.company.findMany({ where: only ? { id: { in: only } } : {}, include: { facilities: true }, orderBy: { code: 'asc' } });
  }
}
