import { Injectable } from '@nestjs/common';
import { BankAccountKind, CbRuleKind } from '@prisma/client';
import { Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { bankAccountFor, DEFAULT_RULES } from './cash-common';

export interface BankAccountInput {
  companyId: string;
  accountId: string;
  code: string;
  name: string;
  kind?: BankAccountKind;
  bankName?: string;
  branch?: string;
  accountNoLast4?: string;
  currency?: string;
  facilityId?: string;
  staleDays?: number;
}

export interface RuleInput {
  companyId: string;
  bankAccountId?: string;
  name: string;
  kind: CbRuleKind;
  priority?: number;
  dateWindowDays?: number;
  autoConfirm?: boolean;
  keywords?: string;
  offsetAccountId?: string;
}

/** Bank account register (each tied to one GL bank account) and the matching rules. Both are master data: cash:approve. */
@Injectable()
export class BankAccountsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async list(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rows = await this.prisma.bankAccount.findMany({ where: { companyId }, orderBy: { code: 'asc' } });
    const accts = await this.prisma.account.findMany({ where: { id: { in: rows.map((r) => r.accountId) } }, select: { id: true, code: true, name: true } });
    const am = new Map(accts.map((a) => [a.id, a]));
    return rows.map((r) => ({ ...r, account: am.get(r.accountId) ?? null }));
  }

  /** GL accounts of control type BANK not yet registered: the candidates for a new bank account. */
  async unregistered(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const taken = await this.prisma.bankAccount.findMany({ where: { companyId }, select: { accountId: true } });
    return this.prisma.account.findMany({ where: { companyId, controlType: 'BANK', active: true, id: { notIn: taken.map((t) => t.accountId) } }, select: { id: true, code: true, name: true, currency: true }, orderBy: { code: 'asc' } });
  }

  async create(user: AuthUser, input: BankAccountInput) {
    assertScope(user, Permission.CASH_APPROVE, input.companyId);
    return this.prisma.tx(async (tx) => {
      const acct = await tx.account.findUnique({ where: { id: input.accountId } });
      if (!acct || acct.companyId !== input.companyId) throw NotFound('Account', input.accountId);
      if (acct.controlType !== 'BANK') throw new DomainError('VALIDATION', `Account ${acct.code} is not a bank (control type BANK) account`, 422);
      if (!acct.isPostable || !acct.active) throw new DomainError('VALIDATION', `Account ${acct.code} is not an active postable account`, 422);
      const company = await tx.company.findUniqueOrThrow({ where: { id: input.companyId } });
      const currency = input.currency ?? acct.currency ?? company.baseCurrency;
      if (acct.currency && acct.currency !== currency) throw new DomainError('VALIDATION', `Account ${acct.code} is restricted to ${acct.currency}`, 422);
      if (input.facilityId) {
        const f = await tx.facility.findUnique({ where: { id: input.facilityId } });
        if (!f || f.companyId !== input.companyId) throw NotFound('Facility', input.facilityId);
      }
      try {
        const b = await tx.bankAccount.create({
          data: { companyId: input.companyId, accountId: acct.id, code: input.code, name: input.name, kind: input.kind ?? 'BANK', bankName: input.bankName, branch: input.branch, accountNoLast4: input.accountNoLast4, currency, facilityId: input.facilityId, staleDays: input.staleDays ?? 30, createdBy: user.id },
        });
        await this.audit.record(tx, { actorId: user.id, action: 'BANK_ACCOUNT_CREATED', entityType: 'cb_bank_account', entityId: b.id, companyId: b.companyId, data: { code: b.code, account: acct.code, currency } });
        return b;
      } catch (e) {
        if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'That GL account or code is already registered as a bank account', 409);
        throw e;
      }
    });
  }

  async update(user: AuthUser, id: string, input: { name?: string; bankName?: string; branch?: string; accountNoLast4?: string; staleDays?: number; active?: boolean }) {
    return this.prisma.tx(async (tx) => {
      const b = await bankAccountFor(tx, user, id, Permission.CASH_APPROVE);
      const out = await tx.bankAccount.update({ where: { id }, data: input });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_ACCOUNT_UPDATED', entityType: 'cb_bank_account', entityId: id, companyId: b.companyId, data: input });
      return out;
    });
  }

  async listRules(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rules = await this.prisma.cbMatchRule.findMany({ where: { companyId }, orderBy: [{ active: 'desc' }, { priority: 'asc' }] });
    return { rules, defaultsInUse: !rules.some((r) => r.active && r.kind !== 'BANK_CHARGE'), defaults: DEFAULT_RULES };
  }

  async createRule(user: AuthUser, input: RuleInput) {
    assertScope(user, Permission.CASH_APPROVE, input.companyId);
    return this.prisma.tx(async (tx) => {
      if (input.bankAccountId) {
        const b = await tx.bankAccount.findUnique({ where: { id: input.bankAccountId } });
        if (!b || b.companyId !== input.companyId) throw NotFound('Bank account', input.bankAccountId);
      }
      if (input.kind === 'BANK_CHARGE') {
        if (!input.keywords?.trim() || !input.offsetAccountId) throw new DomainError('VALIDATION', 'A bank-charge rule needs keywords and an offset account', 422);
        const a = await tx.account.findUnique({ where: { id: input.offsetAccountId } });
        if (!a || a.companyId !== input.companyId) throw NotFound('Account', input.offsetAccountId);
        if (!['NONE', 'SUSPENSE'].includes(a.controlType)) throw new DomainError('VALIDATION', `Account ${a.code} is a control account; bank entries may post only to ordinary accounts or suspense`, 422);
      }
      const r = await tx.cbMatchRule.create({
        data: {
          companyId: input.companyId,
          bankAccountId: input.bankAccountId,
          name: input.name,
          kind: input.kind,
          priority: input.priority ?? 100,
          dateWindowDays: input.dateWindowDays ?? 5,
          // a bank-charge rule only drafts an entry; a person approves it
          autoConfirm: input.kind === 'BANK_CHARGE' ? false : input.autoConfirm ?? input.kind !== 'AMOUNT_DATE',
          keywords: input.kind === 'BANK_CHARGE' ? input.keywords!.split('|').map((k) => k.trim()).filter(Boolean).join('|') : null,
          offsetAccountId: input.kind === 'BANK_CHARGE' ? input.offsetAccountId : null,
          createdBy: user.id,
        },
      });
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_RULE_CREATED', entityType: 'cb_match_rule', entityId: r.id, companyId: r.companyId, data: { name: r.name, kind: r.kind } });
      return r;
    });
  }

  async deactivateRule(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r = await tx.cbMatchRule.findUnique({ where: { id } });
      if (!r) throw NotFound('Matching rule', id);
      assertScope(user, Permission.CASH_APPROVE, r.companyId);
      const out = await tx.cbMatchRule.update({ where: { id }, data: { active: false } });
      await this.audit.record(tx, { actorId: user.id, action: 'CASH_RULE_DEACTIVATED', entityType: 'cb_match_rule', entityId: id, companyId: r.companyId, data: {} });
      return out;
    });
  }
}
