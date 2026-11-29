import { Injectable } from '@nestjs/common';
import { StatementFormat } from '@prisma/client';
import { createHash } from 'crypto';
import { completeStatement, d, ParsedStatement, parseStatement, Permission, StatementParseError } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { bankAccountFor, iso, lastApprovedAsOf, lockBankAccount, s4 } from './cash-common';
import { MatchingService } from './matching.service';
import { BankEntriesService } from './bank-entries.service';

export interface StatementLineInput {
  date: string;
  valueDate?: string;
  amount: string;
  reference?: string;
  description: string;
  counterparty?: string;
  bankTxnId?: string;
  balance?: string;
}

export interface ImportInput {
  bankAccountId: string;
  format: StatementFormat;
  /** File content for CSV, MPESA_CSV and MT940. */
  content?: string;
  fileName?: string;
  /** JSON: lines given directly (e.g. from a bank API). */
  lines?: StatementLineInput[];
  statementRef?: string;
  openingBalance?: string;
  closingBalance?: string;
  periodFrom?: string;
  periodTo?: string;
  autoMatch?: boolean;
}

const MAX_LINES = 20000;

/**
 * Statement import. A statement must add up (opening + lines = closing, running balances consistent), belong to the
 * account (MT940 account number and currency are checked), follow the previous statement without overlap, and is
 * idempotent by file hash. A gap between one statement's closing and the next one's opening is kept and reported.
 */
@Injectable()
export class StatementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly matching: MatchingService,
    private readonly entries: BankEntriesService,
  ) {}

  private parse(input: ImportInput): ParsedStatement {
    try {
      if (input.format === 'JSON') {
        if (!input.lines) throw new StatementParseError('JSON import needs lines');
        return {
          format: 'JSON', statementRef: null, accountNo: null, currency: null, periodFrom: null, periodTo: null, openingBalance: null, closingBalance: null,
          lines: input.lines.map((l) => ({ date: l.date, valueDate: l.valueDate ?? null, amount: d(l.amount), reference: l.reference ?? null, description: l.description, counterparty: l.counterparty ?? null, bankTxnId: l.bankTxnId ?? null, balance: l.balance ? d(l.balance) : null })),
        };
      }
      if (!input.content?.trim()) throw new StatementParseError('The file is empty');
      return parseStatement(input.format, input.content);
    } catch (e) {
      if (e instanceof StatementParseError) throw new DomainError('STATEMENT_INVALID', e.message, 422);
      throw e;
    }
  }

  async import(user: AuthUser, input: ImportInput) {
    const bank0 = await this.prisma.bankAccount.findUnique({ where: { id: input.bankAccountId } });
    if (!bank0) throw NotFound('Bank account', input.bankAccountId);
    assertScope(user, Permission.CASH_MANAGE, bank0.companyId, bank0.facilityId);
    if (!bank0.active) throw new DomainError('INACTIVE', `Bank account ${bank0.code} is inactive`, 422);

    const parsed = this.parse(input);
    if (parsed.lines.length > MAX_LINES) throw new DomainError('STATEMENT_INVALID', `A statement may hold at most ${MAX_LINES} lines`, 422);
    const { statement: st, errors } = completeStatement(parsed, input);
    if (errors.length) throw new DomainError('STATEMENT_INVALID', errors[0], 422, { errors });
    if (st.currency && st.currency !== bank0.currency) throw new DomainError('WRONG_ACCOUNT', `Statement is in ${st.currency}; ${bank0.code} is a ${bank0.currency} account`, 422);
    if (st.accountNo && bank0.accountNoLast4 && !st.accountNo.replace(/\W/g, '').endsWith(bank0.accountNoLast4)) {
      throw new DomainError('WRONG_ACCOUNT', `Statement is for account …${st.accountNo.slice(-4)}, not ${bank0.code} (…${bank0.accountNoLast4})`, 422);
    }
    const txnIds = st.lines.map((l) => l.bankTxnId).filter(Boolean) as string[];
    if (new Set(txnIds).size !== txnIds.length) throw new DomainError('STATEMENT_INVALID', 'The same bank transaction id appears twice in the file', 422);

    const fileHash = createHash('sha256')
      .update(input.format === 'JSON' ? JSON.stringify({ lines: input.lines, o: input.openingBalance, c: input.closingBalance, f: input.periodFrom, t: input.periodTo }) : input.content!)
      .digest('hex');
    const statementRef = input.statementRef?.trim() || st.statementRef || `${bank0.code}/${st.periodFrom}/${st.periodTo}`;
    const totalIn = st.lines.filter((l) => l.amount.gt(0)).reduce((a, l) => a.plus(l.amount), d(0));
    const totalOut = st.lines.filter((l) => l.amount.lt(0)).reduce((a, l) => a.plus(l.amount), d(0)).negated();

    const res = await this.prisma.tx(async (tx) => {
      await lockBankAccount(tx, bank0.id);
      const again = await tx.bankStatement.findUnique({ where: { bankAccountId_fileHash: { bankAccountId: bank0.id, fileHash } } });
      if (again) return { statement: again, duplicate: true };
      const sameRef = await tx.bankStatement.findUnique({ where: { bankAccountId_statementRef: { bankAccountId: bank0.id, statementRef } } });
      if (sameRef) throw new DomainError('DUPLICATE_STATEMENT', `Statement ${statementRef} is already imported with different content`, 409);
      const prev = await tx.bankStatement.findFirst({ where: { bankAccountId: bank0.id }, orderBy: { periodTo: 'desc' } });
      if (prev && st.periodFrom! <= iso(prev.periodTo)) {
        throw new DomainError('STATEMENT_OVERLAP', `Statement starts ${st.periodFrom}, but ${prev.statementRef} already covers up to ${iso(prev.periodTo)}`, 409);
      }
      const approved = await lastApprovedAsOf(tx, bank0.id);
      if (approved && st.periodFrom! <= iso(approved)) throw new DomainError('PERIOD_RECONCILED', `The account is reconciled up to ${iso(approved)}`, 409);
      const continuityDiff = prev ? st.openingBalance!.minus(d(prev.closingBalance.toString())) : null;
      try {
        const created = await tx.bankStatement.create({
          data: {
            companyId: bank0.companyId,
            bankAccountId: bank0.id,
            statementRef,
            format: input.format,
            fileName: input.fileName ?? null,
            fileHash,
            periodFrom: new Date(st.periodFrom!),
            periodTo: new Date(st.periodTo!),
            openingBalance: s4(st.openingBalance!),
            closingBalance: s4(st.closingBalance!),
            totalIn: s4(totalIn),
            totalOut: s4(totalOut),
            lineCount: st.lines.length,
            continuityDiff: continuityDiff ? s4(continuityDiff) : null,
            importedBy: user.id,
          },
        });
        for (let i = 0; i < st.lines.length; i += 1000) {
          await tx.bankStatementLine.createMany({
            data: st.lines.slice(i, i + 1000).map((l, k) => ({
              statementId: created.id,
              bankAccountId: bank0.id,
              lineNo: i + k + 1,
              txnDate: new Date(l.date),
              valueDate: l.valueDate ? new Date(l.valueDate) : null,
              amount: s4(l.amount),
              reference: l.reference?.slice(0, 200) ?? null,
              description: l.description.slice(0, 500),
              counterparty: l.counterparty?.slice(0, 200) ?? null,
              bankTxnId: l.bankTxnId?.slice(0, 100) ?? null,
              balance: l.balance ? s4(l.balance) : null,
            })),
          });
        }
        await this.audit.record(tx, { actorId: user.id, action: 'BANK_STATEMENT_IMPORTED', entityType: 'cb_statement', entityId: created.id, companyId: bank0.companyId, data: { statementRef, format: input.format, lines: st.lines.length, opening: s4(st.openingBalance!), closing: s4(st.closingBalance!), fileHash, continuityDiff: continuityDiff ? s4(continuityDiff) : null } });
        return { statement: created, duplicate: false };
      } catch (e) {
        if (isUniqueViolation(e)) throw new DomainError('DUPLICATE_STATEMENT', 'A bank transaction in this file is already on an earlier statement', 409);
        throw e;
      }
    }, { timeout: 60000 });

    const warnings: string[] = [];
    if (res.statement.continuityDiff && !d(res.statement.continuityDiff.toString()).isZero()) {
      warnings.push(`Opening balance differs from the previous statement's closing balance by ${d(res.statement.continuityDiff.toString()).toFixed(2)}`);
    }
    let autoMatch: unknown = null;
    if (!res.duplicate && input.autoMatch !== false) {
      const m = await this.matching.autoMatch(user, bank0.id);
      const drafted = await this.entries.draftFromRules(user, bank0.id);
      autoMatch = { ...m, bankEntriesDrafted: drafted };
    }
    return { ...res, warnings, autoMatch };
  }

  async list(user: AuthUser, q: { companyId: string; bankAccountId?: string }) {
    assertScope(user, Permission.CASH_READ, q.companyId);
    const rows = await this.prisma.bankStatement.findMany({ where: { companyId: q.companyId, ...(q.bankAccountId ? { bankAccountId: q.bankAccountId } : {}) }, orderBy: [{ periodTo: 'desc' }], take: 200, include: { bankAccount: { select: { code: true, name: true } } } });
    const counts = await this.prisma.bankStatementLine.groupBy({ by: ['statementId', 'status'], where: { statementId: { in: rows.map((r) => r.id) } }, _count: { _all: true } });
    return rows.map((r) => {
      const c = (s: string) => counts.find((x) => x.statementId === r.id && x.status === s)?._count._all ?? 0;
      return { ...r, matched: c('MATCHED'), proposed: c('PROPOSED'), unmatched: c('UNMATCHED') };
    });
  }

  async get(user: AuthUser, id: string) {
    const s = await this.prisma.bankStatement.findUnique({ where: { id }, include: { bankAccount: true, lines: { orderBy: { lineNo: 'asc' } } } });
    if (!s) throw NotFound('Statement', id);
    await this.prisma.tx((tx) => bankAccountFor(tx, user, s.bankAccountId, Permission.CASH_READ));
    const items = await this.prisma.cbMatchItem.findMany({ where: { active: true, statementLineId: { in: s.lines.map((l) => l.id) } }, include: { match: { select: { id: true, kind: true, status: true } } } });
    const im = new Map(items.map((i) => [i.statementLineId!, i.match]));
    return { ...s, lines: s.lines.map((l) => ({ ...l, match: im.get(l.id) ?? null })) };
  }
}
