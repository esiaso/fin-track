import { Injectable } from '@nestjs/common';
import { AccountType, CashFlowClass, ControlAccountType, NormalBalance } from '@prisma/client';
import { Permission } from '@fintrack/shared';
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

  companies(only?: string[]) {
    return this.prisma.company.findMany({ where: only ? { id: { in: only } } : {}, include: { facilities: true }, orderBy: { code: 'asc' } });
  }
}
