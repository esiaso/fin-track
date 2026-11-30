import { Injectable } from '@nestjs/common';
import { d, Permission, toBase } from '@fintrack/shared';
import { approvedRateOn } from '../ledger/fx-rates.service';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JournalsService } from '../ledger/journals.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound, isUniqueViolation } from '../common/errors';
import { addDays, assertApprovalLimit, resolveAccounts, bankAccountFor, iso, lastApprovedAsOf, lockBankAccount, nextDocNo, s4, SOD, statementText, sumOf } from './cash-common';
import { MatchingService } from './matching.service';

export interface BankEntryInput {
  bankAccountId: string;
  statementLineIds: string[];
  offsetAccountId: string;
  description: string;
  entryDate?: string;
}

export interface TransferInput {
  companyId: string;
  fromBankAccountId: string;
  toBankAccountId: string;
  transferDate: string;
  amount: string;
  /** Amount credited to the receiving account in its currency; required when the two currencies differ. */
  toAmount?: string;
  reference: string;
  description?: string;
}

/**
 * Bank-originated items enter the GL only here: a maker drafts an entry from statement lines (or a bank-charge rule
 * drafts it), and a different person approves it within their limit, which posts DR/CR bank against the offset
 * account and clears the statement lines. Transfers between the company's own accounts follow the same control.
 */
@Injectable()
export class BankEntriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly journals: JournalsService,
    private readonly matching: MatchingService,
  ) {}

  private async offsetAccount(tx: Tx, companyId: string, id: string) {
    const a = await tx.account.findUnique({ where: { id } });
    if (!a || a.companyId !== companyId) throw NotFound('Account', id);
    if (!a.active || !a.isPostable) throw new DomainError('VALIDATION', `Account ${a.code} is not an active postable account`, 422);
    if (!['NONE', 'SUSPENSE'].includes(a.controlType)) {
      throw new DomainError('VALIDATION', `Account ${a.code} is a ${a.controlType} control account; its sub-ledger posts to it (use suspense for unidentified items)`, 422);
    }
    return a;
  }

  private async draft(tx: Tx, actorId: string, input: BankEntryInput & { ruleId?: string | null }) {
    const bank = await tx.bankAccount.findUniqueOrThrow({ where: { id: input.bankAccountId } });
    await this.offsetAccount(tx, bank.companyId, input.offsetAccountId);
    const lines = await tx.bankStatementLine.findMany({ where: { id: { in: input.statementLineIds }, bankAccountId: bank.id } });
    if (!lines.length || lines.length !== new Set(input.statementLineIds).size) throw new DomainError('NOT_FOUND', 'Select statement lines of this account', 404);
    const amount = sumOf(lines);
    if (amount.isZero()) throw new DomainError('VALIDATION', 'The selected statement lines net to zero; match them to each other instead', 422);
    const approved = await lastApprovedAsOf(tx, bank.id);
    const latest = lines.map((l) => iso(l.txnDate)).sort().pop()!;
    const floor = approved ? iso(addDays(approved, 1)) : latest;
    const entryDate = input.entryDate ?? (latest > floor ? latest : floor);
    if (approved && entryDate <= iso(approved)) throw new DomainError('PERIOD_RECONCILED', `Entry date must be after the approved reconciliation of ${iso(approved)}`, 409);
    if (entryDate < latest) throw new DomainError('VALIDATION', 'Entry date cannot be before the statement lines it records', 422);
    const match = await this.matching.createMatch(tx, { bank, kind: 'BANK_ENTRY', status: 'PROPOSED', statementLineIds: input.statementLineIds, glLineIds: [], allowUnbalanced: true, minClearedOn: entryDate, actorId, ruleId: input.ruleId ?? null });
    const entryNo = await nextDocNo(tx, bank.companyId, 'CASH_BANK_ENTRY', 'BE');
    return tx.cbBankEntry.create({ data: { companyId: bank.companyId, bankAccountId: bank.id, entryNo, entryDate: new Date(entryDate), offsetAccountId: input.offsetAccountId, amount: s4(amount), description: input.description.slice(0, 300), ruleId: input.ruleId ?? null, matchId: match.id, createdBy: actorId } });
  }

  async create(user: AuthUser, input: BankEntryInput) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, input.bankAccountId, Permission.CASH_MANAGE);
      await lockBankAccount(tx, bank.id);
      const e = await this.draft(tx, user.id, input);
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_ENTRY_DRAFTED', entityType: 'cb_bank_entry', entityId: e.id, companyId: e.companyId, data: { entryNo: e.entryNo, amount: e.amount.toString(), lines: input.statementLineIds.length } });
      return e;
    });
  }

  /** Bank-charge rules: one draft entry per open statement line whose text contains a rule keyword. */
  async draftFromRules(user: AuthUser, bankAccountId: string) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_MANAGE);
      await lockBankAccount(tx, bank.id);
      const rules = await tx.cbMatchRule.findMany({ where: { companyId: bank.companyId, active: true, kind: 'BANK_CHARGE', OR: [{ bankAccountId: null }, { bankAccountId }] }, orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] });
      if (!rules.length) return 0;
      const open = await tx.bankStatementLine.findMany({ where: { bankAccountId, status: 'UNMATCHED' }, orderBy: [{ txnDate: 'asc' }, { lineNo: 'asc' }] });
      const approved = await lastApprovedAsOf(tx, bankAccountId);
      let n = 0;
      for (const l of open) {
        const text = statementText(l).toUpperCase();
        const rule = rules.find((r) => r.keywords!.split('|').some((k) => k && text.includes(k.toUpperCase())));
        if (!rule) continue;
        if (approved && iso(l.txnDate) <= iso(approved)) continue;
        const e = await this.draft(tx, user.id, { bankAccountId, statementLineIds: [l.id], offsetAccountId: rule.offsetAccountId!, description: `${rule.name}: ${l.description}`, ruleId: rule.id });
        await this.audit.record(tx, { actorId: user.id, action: 'BANK_ENTRY_DRAFTED', entityType: 'cb_bank_entry', entityId: e.id, companyId: e.companyId, data: { entryNo: e.entryNo, amount: e.amount.toString(), rule: rule.name } });
        n++;
      }
      return n;
    }, { timeout: 60000 });
  }

  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const e0 = await tx.cbBankEntry.findUnique({ where: { id } });
      if (!e0) throw NotFound('Bank entry', id);
      const bank = await bankAccountFor(tx, user, e0.bankAccountId, Permission.CASH_APPROVE);
      await lockBankAccount(tx, bank.id);
      const e = await tx.cbBankEntry.findUniqueOrThrow({ where: { id } });
      if (e.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Entry is ${e.status}`, 409);
      if (e.createdBy === user.id) throw SOD('bank entry');
      const amount = d(e.amount.toString());
      await assertApprovalLimit(tx, user, e.companyId, 'BANK_ENTRY', amount.abs());
      const approved = await lastApprovedAsOf(tx, bank.id);
      if (approved && e.entryDate <= approved) throw new DomainError('PERIOD_RECONCILED', `Entry date is inside the reconciliation approved at ${iso(approved)}; reject and redraft it`, 409);
      const offset = await this.offsetAccount(tx, e.companyId, e.offsetAccountId);
      const amt = s4(amount.abs());
      const inflow = amount.gt(0);
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: e.companyId,
        facilityId: bank.facilityId,
        journalDate: iso(e.entryDate),
        description: `Bank entry ${e.entryNo}: ${e.description}`,
        idempotencyKey: `CASH_BANK_ENTRY:${e.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'cb_bank_entry',
        sourceEntityId: e.id,
        lines: [
          { accountId: bank.accountId, currency: bank.currency, debit: inflow ? amt : '0', credit: inflow ? '0' : amt, facilityId: bank.facilityId, description: `${e.entryNo} ${e.description}`, dimensions: { bank_entry: e.entryNo } },
          { accountId: offset.id, currency: bank.currency, debit: inflow ? '0' : amt, credit: inflow ? amt : '0', facilityId: bank.facilityId, description: e.description, dimensions: { bank_entry: e.entryNo } },
        ],
      });
      const bankLine = journal.lines.find((l) => l.accountId === bank.accountId)!;
      await tx.cbMatchItem.create({ data: { matchId: e.matchId, journalLineId: bankLine.id, amount: s4(amount) } });
      await tx.cbMatch.update({ where: { id: e.matchId }, data: { status: 'CONFIRMED', glTotal: s4(amount), confirmedBy: user.id, confirmedAt: new Date() } });
      const items = await tx.cbMatchItem.findMany({ where: { matchId: e.matchId, statementLineId: { not: null } } });
      await tx.bankStatementLine.updateMany({ where: { id: { in: items.map((i) => i.statementLineId!) } }, data: { status: 'MATCHED' } });
      const out = await tx.cbBankEntry.update({ where: { id }, data: { status: 'POSTED', journalId: journal.id, decidedBy: user.id, decidedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_ENTRY_POSTED', entityType: 'cb_bank_entry', entityId: id, companyId: e.companyId, data: { entryNo: e.entryNo, journalId: journal.id, amount: s4(amount) } });
      return out;
    });
  }

  /** A checker rejects a draft, or its maker withdraws it; the statement lines become open again. */
  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const e0 = await tx.cbBankEntry.findUnique({ where: { id } });
      if (!e0) throw NotFound('Bank entry', id);
      const byMaker = e0.createdBy === user.id;
      const bank = await bankAccountFor(tx, user, e0.bankAccountId, byMaker ? Permission.CASH_MANAGE : Permission.CASH_APPROVE);
      await lockBankAccount(tx, bank.id);
      const e = await tx.cbBankEntry.findUniqueOrThrow({ where: { id } });
      if (e.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Entry is ${e.status}`, 409);
      const m = await tx.cbMatch.findUniqueOrThrow({ where: { id: e.matchId }, include: { items: true } });
      await this.matching.release(tx, m, 'REJECTED', user.id, reason);
      const out = await tx.cbBankEntry.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'BANK_ENTRY_CANCELLED' : 'BANK_ENTRY_REJECTED', entityType: 'cb_bank_entry', entityId: id, companyId: e.companyId, data: { reason } });
      return out;
    });
  }

  async list(user: AuthUser, q: { companyId: string; bankAccountId?: string; status?: 'DRAFT' | 'POSTED' | 'REJECTED' | 'CANCELLED' }) {
    assertScope(user, Permission.CASH_READ, q.companyId);
    const rows = await this.prisma.cbBankEntry.findMany({ where: { companyId: q.companyId, ...(q.bankAccountId ? { bankAccountId: q.bankAccountId } : {}), ...(q.status ? { status: q.status } : {}) }, orderBy: { createdAt: 'desc' }, take: 300 });
    const [accts, banks, items] = await Promise.all([
      this.prisma.account.findMany({ where: { id: { in: rows.map((r) => r.offsetAccountId) } }, select: { id: true, code: true, name: true } }),
      this.prisma.bankAccount.findMany({ where: { id: { in: rows.map((r) => r.bankAccountId) } }, select: { id: true, code: true, name: true } }),
      this.prisma.cbMatchItem.findMany({ where: { matchId: { in: rows.map((r) => r.matchId) }, statementLineId: { not: null } } }),
    ]);
    const lines = await this.prisma.bankStatementLine.findMany({ where: { id: { in: items.map((i) => i.statementLineId!) } }, select: { id: true, txnDate: true, reference: true, description: true, amount: true } });
    const am = new Map(accts.map((a) => [a.id, a]));
    const bm = new Map(banks.map((b) => [b.id, b]));
    const lm = new Map(lines.map((l) => [l.id, l]));
    return rows.map((r) => ({ ...r, offsetAccount: am.get(r.offsetAccountId) ?? null, bankAccount: bm.get(r.bankAccountId) ?? null, statementLines: items.filter((i) => i.matchId === r.matchId).map((i) => lm.get(i.statementLineId!)).filter(Boolean) }));
  }

  // ── transfers between own accounts ──

  async createTransfer(user: AuthUser, input: TransferInput) {
    assertScope(user, Permission.CASH_MANAGE, input.companyId);
    return this.prisma.tx(async (tx) => {
      const [from, to] = await Promise.all([tx.bankAccount.findUnique({ where: { id: input.fromBankAccountId } }), tx.bankAccount.findUnique({ where: { id: input.toBankAccountId } })]);
      if (!from || from.companyId !== input.companyId) throw NotFound('Bank account', input.fromBankAccountId);
      if (!to || to.companyId !== input.companyId) throw NotFound('Bank account', input.toBankAccountId);
      if (from.id === to.id) throw new DomainError('VALIDATION', 'Transfer to the same account', 422);
      if (!from.active || !to.active) throw new DomainError('INACTIVE', 'Both accounts must be active', 422);
      const cross = from.currency !== to.currency;
      if (cross && !input.toAmount) throw new DomainError('VALIDATION', `A ${from.currency} to ${to.currency} transfer needs the ${to.currency} amount received`, 422);
      if (!cross && input.toAmount && !d(input.toAmount).eq(d(input.amount))) throw new DomainError('VALIDATION', 'Both accounts are in the same currency; the amount received must equal the amount sent', 422);
      if (cross && d(input.toAmount!).lte(0)) throw new DomainError('VALIDATION', 'The amount received must be positive', 422);
      const transferNo = await nextDocNo(tx, input.companyId, 'CASH_TRANSFER', 'TRF');
      try {
        const t = await tx.cbTransfer.create({ data: { companyId: input.companyId, transferNo, fromBankAccountId: from.id, toBankAccountId: to.id, transferDate: new Date(input.transferDate), amount: s4(d(input.amount)), toAmount: cross ? s4(d(input.toAmount!)) : null, reference: input.reference, description: input.description, createdBy: user.id } });
        await this.audit.record(tx, { actorId: user.id, action: 'BANK_TRANSFER_DRAFTED', entityType: 'cb_transfer', entityId: t.id, companyId: t.companyId, data: { transferNo, amount: t.amount.toString(), from: from.code, to: to.code } });
        return t;
      } catch (e) {
        if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', `A transfer with reference ${input.reference} already exists`, 409);
        throw e;
      }
    });
  }

  async approveTransfer(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const t0 = await tx.cbTransfer.findUnique({ where: { id } });
      if (!t0) throw NotFound('Transfer', id);
      assertScope(user, Permission.CASH_APPROVE, t0.companyId);
      await tx.$queryRaw`SELECT id FROM cb_transfers WHERE id = ${id}::uuid FOR UPDATE`;
      const t = await tx.cbTransfer.findUniqueOrThrow({ where: { id } });
      if (t.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Transfer is ${t.status}`, 409);
      if (t.createdBy === user.id) throw SOD('transfer');
      const [from, to] = await Promise.all([tx.bankAccount.findUniqueOrThrow({ where: { id: t.fromBankAccountId } }), tx.bankAccount.findUniqueOrThrow({ where: { id: t.toBankAccountId } })]);
      await assertApprovalLimit(tx, user, t.companyId, 'BANK_TRANSFER', d(t.amount.toString()), { currency: from.currency, date: iso(t.transferDate) });
      const amt = s4(d(t.amount.toString()));
      const received = t.toAmount ? s4(d(t.toAmount.toString())) : amt;
      const cross = from.currency !== to.currency;
      // Cross-currency (A-FX-05): each bank moves at the register rate of the day. A journal balances in each currency,
      // so the legs meet in FX clearing; the sending leg is valued at the deal (what was received), which keeps clearing
      // at zero in base, and the dealing spread against the register rate is a realised difference.
      const fxKey = cross ? await resolveAccounts(tx, t.companyId, ['FX_REALISED', 'FX_CLEARING']) : null;
      const receivedBase = cross ? toBase(received, (await approvedRateOn(tx, t.companyId, to.currency, iso(t.transferDate))).rate) : null;
      const dims = { transfer: t.transferNo, bank_reference: t.reference, ...(cross ? { implied_rate: d(received).div(d(amt)).toFixed(6) } : {}) };
      const { journal } = await this.journals.postSystemJournal(tx, user.id, {
        companyId: t.companyId,
        journalDate: iso(t.transferDate),
        description: `Transfer ${t.transferNo} ${from.code} to ${to.code} ${t.reference}`,
        idempotencyKey: `CASH_TRANSFER:${t.id}`,
        source: 'FINTRACK',
        sourceEntityType: 'cb_transfer',
        sourceEntityId: t.id,
        fxDifferenceAccountId: fxKey?.get('FX_REALISED'),
        lines: cross
          ? [
              { accountId: to.accountId, currency: to.currency, debit: received, credit: '0', facilityId: to.facilityId, description: `${t.transferNo} from ${from.code} ${t.reference}`, dimensions: dims },
              { accountId: fxKey!.get('FX_CLEARING')!, currency: to.currency, debit: '0', credit: received, facilityId: to.facilityId, description: `${t.transferNo} ${to.currency} leg`, dimensions: dims },
              { accountId: fxKey!.get('FX_CLEARING')!, currency: from.currency, debit: amt, credit: '0', fxRate: receivedBase!.div(d(amt)).toFixed(10), baseDebit: receivedBase!.toFixed(4), baseCredit: '0', facilityId: from.facilityId, description: `${t.transferNo} ${from.currency} leg`, dimensions: dims },
              { accountId: from.accountId, currency: from.currency, debit: '0', credit: amt, facilityId: from.facilityId, description: `${t.transferNo} to ${to.code} ${t.reference}`, dimensions: dims },
            ]
          : [
              { accountId: to.accountId, currency: to.currency, debit: amt, credit: '0', facilityId: to.facilityId, description: `${t.transferNo} from ${from.code} ${t.reference}`, dimensions: dims },
              { accountId: from.accountId, currency: from.currency, debit: '0', credit: amt, facilityId: from.facilityId, description: `${t.transferNo} to ${to.code} ${t.reference}`, dimensions: dims },
            ],
      });
      const out = await tx.cbTransfer.update({ where: { id }, data: { status: 'POSTED', journalId: journal.id, decidedBy: user.id, decidedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_TRANSFER_POSTED', entityType: 'cb_transfer', entityId: id, companyId: t.companyId, data: { transferNo: t.transferNo, journalId: journal.id } });
      return out;
    });
  }

  async rejectTransfer(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const t0 = await tx.cbTransfer.findUnique({ where: { id } });
      if (!t0) throw NotFound('Transfer', id);
      const byMaker = t0.createdBy === user.id;
      assertScope(user, byMaker ? Permission.CASH_MANAGE : Permission.CASH_APPROVE, t0.companyId);
      await tx.$queryRaw`SELECT id FROM cb_transfers WHERE id = ${id}::uuid FOR UPDATE`;
      const t = await tx.cbTransfer.findUniqueOrThrow({ where: { id } });
      if (t.status !== 'DRAFT') throw new DomainError('INVALID_STATUS', `Transfer is ${t.status}`, 409);
      const out = await tx.cbTransfer.update({ where: { id }, data: { status: byMaker ? 'CANCELLED' : 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: byMaker ? 'BANK_TRANSFER_CANCELLED' : 'BANK_TRANSFER_REJECTED', entityType: 'cb_transfer', entityId: id, companyId: t.companyId, data: { reason } });
      return out;
    });
  }

  async listTransfers(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const rows = await this.prisma.cbTransfer.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 300 });
    const banks = await this.prisma.bankAccount.findMany({ where: { companyId }, select: { id: true, code: true, name: true, currency: true } });
    const bm = new Map(banks.map((b) => [b.id, b]));
    return rows.map((r) => ({ ...r, from: bm.get(r.fromBankAccountId) ?? null, to: bm.get(r.toBankAccountId) ?? null }));
  }
}
