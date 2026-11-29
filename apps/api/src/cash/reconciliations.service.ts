import { Injectable } from '@nestjs/common';
import { BankAccount } from '@prisma/client';
import { d, Permission, reconciliationFigures } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { bankAccountFor, iso, lastApprovedAsOf, lockBankAccount, s4, SOD } from './cash-common';

type Item = { id: string; date: string; amount: string; ref: string | null; description: string };

/**
 * Bank reconciliation at a statement end date:
 *   adjusted bank = statement closing + deposits in transit - unpresented payments
 *   adjusted book = GL balance + unrecorded bank credits - unrecorded bank debits
 * An item counts as cleared at the date only if its match is confirmed and clears on or before it. The difference must
 * be nil to approve; the preparer cannot approve; an approved date freezes every match that clears on or before it.
 */
@Injectable()
export class ReconciliationsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async compute(tx: Tx, bank: BankAccount, asOf: string) {
    const statement = await tx.bankStatement.findFirst({ where: { bankAccountId: bank.id, periodTo: new Date(asOf) }, orderBy: { importedAt: 'desc' } });
    if (!statement) throw new DomainError('NO_STATEMENT', `No statement of ${bank.code} ends on ${asOf}; reconcile at a statement end date`, 422);
    const [gl] = await tx.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS total
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
       WHERE jl.account_id = ${bank.accountId}::uuid AND jl.currency = ${bank.currency} AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${asOf}::date`;
    const uncleared = await tx.$queryRaw<{ id: string; date: Date; amount: string; ref: string | null; description: string }[]>`
      SELECT jl.id, j.journal_date AS date, (jl.debit - jl.credit)::text AS amount, j.journal_no AS ref, COALESCE(jl.description, j.description) AS description
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
       WHERE jl.account_id = ${bank.accountId}::uuid AND jl.currency = ${bank.currency} AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${asOf}::date
         AND NOT EXISTS (SELECT 1 FROM cb_match_items mi JOIN cb_matches m ON m.id = mi.match_id
                          WHERE mi.journal_line_id = jl.id AND mi.active AND m.status = 'CONFIRMED' AND m.cleared_on <= ${asOf}::date)
       ORDER BY j.journal_date, j.journal_no`;
    const unrecorded = await tx.$queryRaw<{ id: string; date: Date; amount: string; ref: string | null; description: string }[]>`
      SELECT l.id, l.txn_date AS date, l.amount::text AS amount, l.reference AS ref, l.description
        FROM cb_statement_lines l JOIN cb_statements s ON s.id = l.statement_id
       WHERE l.bank_account_id = ${bank.id}::uuid AND s.period_to <= ${asOf}::date
         AND NOT EXISTS (SELECT 1 FROM cb_match_items mi JOIN cb_matches m ON m.id = mi.match_id
                          WHERE mi.statement_line_id = l.id AND mi.active AND m.status = 'CONFIRMED' AND m.cleared_on <= ${asOf}::date)
       ORDER BY l.txn_date, l.line_no`;
    const gaps = await tx.bankStatement.findMany({ where: { bankAccountId: bank.id, periodTo: { lte: new Date(asOf) }, continuityDiff: { not: null } }, select: { statementRef: true, continuityDiff: true } });
    const f = reconciliationFigures({
      statementBalance: d(statement.closingBalance.toString()),
      glBalance: d(gl.total),
      unclearedGl: uncleared.map((u) => d(u.amount)),
      unrecordedStatement: unrecorded.map((u) => d(u.amount)),
    });
    const map = (r: { id: string; date: Date; amount: string; ref: string | null; description: string }): Item => ({ id: r.id, date: iso(r.date), amount: s4(d(r.amount)), ref: r.ref, description: r.description });
    return {
      statement,
      figures: {
        statementBalance: s4(d(statement.closingBalance.toString())),
        glBalance: s4(d(gl.total)),
        depositsInTransit: s4(f.depositsInTransit),
        unpresentedPayments: s4(f.unpresentedPayments),
        unrecordedCredits: s4(f.unrecordedCredits),
        unrecordedDebits: s4(f.unrecordedDebits),
        adjustedBank: s4(f.adjustedBank),
        adjustedBook: s4(f.adjustedBook),
        difference: s4(f.difference),
      },
      snapshot: {
        unclearedGl: uncleared.map(map),
        unrecordedStatement: unrecorded.map(map),
        continuityGaps: gaps.filter((g) => !d(g.continuityDiff!.toString()).isZero()).map((g) => ({ statementRef: g.statementRef, difference: s4(d(g.continuityDiff!.toString())) })),
      },
    };
  }

  /** What a reconciliation would show now, without saving it. */
  async preview(user: AuthUser, bankAccountId: string, asOf: string) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_READ);
      const c = await this.compute(tx, bank, asOf);
      return { bankAccount: bank, asOfDate: asOf, statementRef: c.statement.statementRef, ...c.figures, ...c.snapshot };
    });
  }

  /** Prepare and sign off as preparer; replaces this account's reconciliation still awaiting approval, if any. */
  async prepare(user: AuthUser, bankAccountId: string, asOf: string, note?: string) {
    return this.prisma.tx(async (tx) => {
      const bank = await bankAccountFor(tx, user, bankAccountId, Permission.CASH_MANAGE);
      await lockBankAccount(tx, bank.id);
      const approved = await lastApprovedAsOf(tx, bank.id);
      if (approved && asOf <= iso(approved)) throw new DomainError('PERIOD_RECONCILED', `${bank.code} is already reconciled up to ${iso(approved)}`, 409);
      const c = await this.compute(tx, bank, asOf);
      const open = await tx.cbReconciliation.findFirst({ where: { bankAccountId, status: 'SUBMITTED' } });
      if (open) await tx.cbReconciliation.update({ where: { id: open.id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: 'Superseded by a newer preparation' } });
      const r = await tx.cbReconciliation.create({ data: { companyId: bank.companyId, bankAccountId: bank.id, statementId: c.statement.id, asOfDate: new Date(asOf), ...c.figures, snapshot: c.snapshot, note: note ?? null, preparedBy: user.id } });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_RECON_PREPARED', entityType: 'cb_reconciliation', entityId: r.id, companyId: r.companyId, data: { asOf, difference: c.figures.difference } });
      return r;
    });
  }

  async approve(user: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.cbReconciliation.findUnique({ where: { id } });
      if (!r0) throw NotFound('Reconciliation', id);
      const bank = await bankAccountFor(tx, user, r0.bankAccountId, Permission.CASH_APPROVE);
      await lockBankAccount(tx, bank.id);
      const r = await tx.cbReconciliation.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'SUBMITTED') throw new DomainError('INVALID_STATUS', `Reconciliation is ${r.status}`, 409);
      if (r.preparedBy === user.id) throw SOD('reconciliation');
      const asOf = iso(r.asOfDate);
      const approved = await lastApprovedAsOf(tx, bank.id);
      if (approved && asOf <= iso(approved)) throw new DomainError('PERIOD_RECONCILED', `${bank.code} is already reconciled up to ${iso(approved)}`, 409);
      const c = await this.compute(tx, bank, asOf);
      const stored = r.snapshot as { unclearedGl: Item[]; unrecordedStatement: Item[] };
      const sameItems = (a: Item[], b: Item[]) => a.length === b.length && a.every((x, i) => x.id === b[i].id && x.amount === b[i].amount);
      const changed = c.figures.glBalance !== s4(d(r.glBalance.toString())) || c.figures.statementBalance !== s4(d(r.statementBalance.toString())) || !sameItems(c.snapshot.unclearedGl, stored.unclearedGl) || !sameItems(c.snapshot.unrecordedStatement, stored.unrecordedStatement);
      if (changed) throw new DomainError('RECON_STALE', 'Postings or matches changed since this reconciliation was prepared; prepare it again', 409);
      if (!d(c.figures.difference).isZero()) throw new DomainError('UNEXPLAINED_DIFFERENCE', `Adjusted bank and book balances differ by ${d(c.figures.difference).toFixed(2)}`, 422, { difference: c.figures.difference });
      const out = await tx.cbReconciliation.update({ where: { id }, data: { status: 'APPROVED', decidedBy: user.id, decidedAt: new Date() } });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_RECON_APPROVED', entityType: 'cb_reconciliation', entityId: id, companyId: r.companyId, data: { asOf, glBalance: c.figures.glBalance, statementBalance: c.figures.statementBalance, uncleared: c.snapshot.unclearedGl.length, unrecorded: c.snapshot.unrecordedStatement.length } });
      return out;
    });
  }

  async reject(user: AuthUser, id: string, reason: string) {
    return this.prisma.tx(async (tx) => {
      const r0 = await tx.cbReconciliation.findUnique({ where: { id } });
      if (!r0) throw NotFound('Reconciliation', id);
      const byPreparer = r0.preparedBy === user.id;
      const bank = await bankAccountFor(tx, user, r0.bankAccountId, byPreparer ? Permission.CASH_MANAGE : Permission.CASH_APPROVE);
      await lockBankAccount(tx, bank.id);
      const r = await tx.cbReconciliation.findUniqueOrThrow({ where: { id } });
      if (r.status !== 'SUBMITTED') throw new DomainError('INVALID_STATUS', `Reconciliation is ${r.status}`, 409);
      const out = await tx.cbReconciliation.update({ where: { id }, data: { status: 'REJECTED', decidedBy: user.id, decidedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, { actorId: user.id, action: 'BANK_RECON_REJECTED', entityType: 'cb_reconciliation', entityId: id, companyId: r.companyId, data: { reason } });
      return out;
    });
  }

  async list(user: AuthUser, q: { companyId: string; bankAccountId?: string }) {
    assertScope(user, Permission.CASH_READ, q.companyId);
    const rows = await this.prisma.cbReconciliation.findMany({ where: { companyId: q.companyId, ...(q.bankAccountId ? { bankAccountId: q.bankAccountId } : {}) }, orderBy: [{ asOfDate: 'desc' }, { preparedAt: 'desc' }], take: 200, omit: { snapshot: true } });
    const banks = await this.prisma.bankAccount.findMany({ where: { companyId: q.companyId }, select: { id: true, code: true, name: true } });
    const bm = new Map(banks.map((b) => [b.id, b]));
    return rows.map((r) => ({ ...r, bankAccount: bm.get(r.bankAccountId) ?? null }));
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.cbReconciliation.findUnique({ where: { id } });
    if (!r) throw NotFound('Reconciliation', id);
    const bank = await this.prisma.tx((tx) => bankAccountFor(tx, user, r.bankAccountId, Permission.CASH_READ));
    const statement = await this.prisma.bankStatement.findUnique({ where: { id: r.statementId }, select: { statementRef: true, periodFrom: true, periodTo: true } });
    const users = await this.prisma.user.findMany({ where: { id: { in: [r.preparedBy, r.decidedBy].filter(Boolean) as string[] } }, select: { id: true, displayName: true } });
    const um = new Map(users.map((u) => [u.id, u.displayName]));
    return { ...r, bankAccount: bank, statement, preparedByName: um.get(r.preparedBy) ?? null, decidedByName: r.decidedBy ? um.get(r.decidedBy) ?? null : null };
  }
}
