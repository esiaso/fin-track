import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { addDays, iso, s4 } from './cash-common';

export type CashExceptionType = 'STATEMENT_UNMATCHED' | 'GL_STALE' | 'PROPOSED_MATCH' | 'DRAFT_ENTRY' | 'DRAFT_TRANSFER' | 'CONTINUITY_GAP' | 'RECON_OVERDUE' | 'RECON_AWAITING_APPROVAL' | 'NO_STATEMENT';

const STATEMENT_GRACE_DAYS = 3;

/** Cash position per account and the reconciliation exception queue. GL is the book balance; statements are evidence. */
@Injectable()
export class CashReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async position(user: AuthUser, companyId: string, asOf?: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const date = asOf ?? iso(new Date());
    const banks = await this.prisma.bankAccount.findMany({ where: { companyId }, orderBy: { code: 'asc' } });
    const accts = await this.prisma.account.findMany({ where: { id: { in: banks.map((b) => b.accountId) } }, select: { id: true, code: true, name: true } });
    const am = new Map(accts.map((a) => [a.id, a]));
    const rows = await Promise.all(
      banks.map(async (b) => {
        const [[gl], [openGl], lastSt, lastRec, pendingRec, um, proposed, drafts] = await Promise.all([
          this.prisma.$queryRaw<{ total: string }[]>`
            SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS total FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
             WHERE jl.account_id = ${b.accountId}::uuid AND jl.currency = ${b.currency} AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${date}::date`,
          this.prisma.$queryRaw<{ n: number; total: string; oldest: Date | null }[]>`
            SELECT COUNT(*)::int AS n, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS total, MIN(j.journal_date) AS oldest FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
             WHERE jl.account_id = ${b.accountId}::uuid AND jl.currency = ${b.currency} AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${date}::date
               AND NOT EXISTS (SELECT 1 FROM cb_match_items mi WHERE mi.journal_line_id = jl.id AND mi.active)`,
          this.prisma.bankStatement.findFirst({ where: { bankAccountId: b.id }, orderBy: { periodTo: 'desc' } }),
          this.prisma.cbReconciliation.findFirst({ where: { bankAccountId: b.id, status: 'APPROVED' }, orderBy: { asOfDate: 'desc' }, omit: { snapshot: true } }),
          this.prisma.cbReconciliation.findFirst({ where: { bankAccountId: b.id, status: 'SUBMITTED' }, omit: { snapshot: true } }),
          this.prisma.bankStatementLine.aggregate({ where: { bankAccountId: b.id, status: 'UNMATCHED' }, _count: { _all: true }, _sum: { amount: true } }),
          this.prisma.cbMatch.count({ where: { bankAccountId: b.id, status: 'PROPOSED', kind: { not: 'BANK_ENTRY' } } }),
          this.prisma.cbBankEntry.count({ where: { bankAccountId: b.id, status: 'DRAFT' } }),
        ]);
        return {
          id: b.id,
          code: b.code,
          name: b.name,
          kind: b.kind,
          bankName: b.bankName,
          accountNoLast4: b.accountNoLast4,
          currency: b.currency,
          active: b.active,
          account: am.get(b.accountId) ?? null,
          glBalance: s4(d(gl.total)),
          statement: lastSt ? { id: lastSt.id, statementRef: lastSt.statementRef, periodTo: iso(lastSt.periodTo), closingBalance: s4(d(lastSt.closingBalance.toString())) } : null,
          lastReconciled: lastRec ? { id: lastRec.id, asOfDate: iso(lastRec.asOfDate), statementBalance: s4(d(lastRec.statementBalance.toString())) } : null,
          awaitingApproval: pendingRec ? { id: pendingRec.id, asOfDate: iso(pendingRec.asOfDate), difference: s4(d(pendingRec.difference.toString())) } : null,
          unmatchedStatement: { count: um._count._all, amount: s4(d((um._sum.amount ?? 0).toString())) },
          openGl: { count: openGl.n, amount: s4(d(openGl.total)), oldest: openGl.oldest ? iso(openGl.oldest) : null },
          proposedMatches: proposed,
          draftEntries: drafts,
        };
      }),
    );
    const byCurrency = new Map<string, Decimal>();
    for (const r of rows) byCurrency.set(r.currency, (byCurrency.get(r.currency) ?? d(0)).plus(d(r.glBalance)));
    return { asOf: date, accounts: rows, totals: [...byCurrency.entries()].map(([currency, total]) => ({ currency, glBalance: s4(total) })) };
  }

  /** Everything that needs attention before the accounts can be reconciled and signed off. */
  async exceptions(user: AuthUser, companyId: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const today = new Date();
    const todayIso = iso(today);
    const lastMonthEnd = iso(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0)));
    const banks = await this.prisma.bankAccount.findMany({ where: { companyId, active: true }, orderBy: { code: 'asc' } });
    const out: { type: CashExceptionType; bankAccountId: string | null; bankAccount: string | null; count: number; amount: string | null; oldest: string | null; message: string }[] = [];
    for (const b of banks) {
      const label = `${b.code} ${b.name}`;
      const graceIso = iso(addDays(today, -STATEMENT_GRACE_DAYS));
      const staleIso = iso(addDays(today, -b.staleDays));
      const [um, stale, proposed, drafts, gaps, lastRec, pending, anySt] = await Promise.all([
        this.prisma.bankStatementLine.aggregate({ where: { bankAccountId: b.id, status: 'UNMATCHED', txnDate: { lte: new Date(graceIso) } }, _count: { _all: true }, _sum: { amount: true }, _min: { txnDate: true } }),
        this.prisma.$queryRaw<{ n: number; total: string; oldest: Date | null }[]>`
          SELECT COUNT(*)::int AS n, COALESCE(SUM(jl.debit - jl.credit), 0)::text AS total, MIN(j.journal_date) AS oldest FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
           WHERE jl.account_id = ${b.accountId}::uuid AND jl.currency = ${b.currency} AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${staleIso}::date
             AND NOT EXISTS (SELECT 1 FROM cb_match_items mi WHERE mi.journal_line_id = jl.id AND mi.active)`,
        this.prisma.cbMatch.aggregate({ where: { bankAccountId: b.id, status: 'PROPOSED', kind: { not: 'BANK_ENTRY' } }, _count: { _all: true }, _sum: { statementTotal: true }, _min: { clearedOn: true } }),
        this.prisma.cbBankEntry.aggregate({ where: { bankAccountId: b.id, status: 'DRAFT' }, _count: { _all: true }, _sum: { amount: true }, _min: { entryDate: true } }),
        this.prisma.bankStatement.findMany({ where: { bankAccountId: b.id, continuityDiff: { not: 0 } }, select: { statementRef: true, continuityDiff: true, periodFrom: true } }),
        this.prisma.cbReconciliation.findFirst({ where: { bankAccountId: b.id, status: 'APPROVED' }, orderBy: { asOfDate: 'desc' }, select: { asOfDate: true } }),
        this.prisma.cbReconciliation.findFirst({ where: { bankAccountId: b.id, status: 'SUBMITTED' }, select: { asOfDate: true, difference: true } }),
        this.prisma.bankStatement.count({ where: { bankAccountId: b.id } }),
      ]);
      const add = (type: CashExceptionType, count: number, amount: Decimal | null, oldest: Date | string | null, message: string) =>
        count && out.push({ type, bankAccountId: b.id, bankAccount: label, count, amount: amount ? s4(amount) : null, oldest: oldest ? (typeof oldest === 'string' ? oldest : iso(oldest)) : null, message });
      if (!anySt) add('NO_STATEMENT', 1, null, null, 'No statement imported yet');
      add('STATEMENT_UNMATCHED', um._count._all, d((um._sum.amount ?? 0).toString()), um._min.txnDate, `Statement lines older than ${STATEMENT_GRACE_DAYS} days with no ledger match`);
      add('GL_STALE', stale[0].n, d(stale[0].total), stale[0].oldest, `Ledger items not through the bank after ${b.staleDays} days (stale cheques, missing deposits)`);
      add('PROPOSED_MATCH', proposed._count._all, d((proposed._sum.statementTotal ?? 0).toString()), proposed._min.clearedOn, 'Suggested matches waiting to be confirmed');
      add('DRAFT_ENTRY', drafts._count._all, d((drafts._sum.amount ?? 0).toString()), drafts._min.entryDate, 'Bank entries (charges, interest, unidentified items) waiting for approval');
      if (gaps.length) add('CONTINUITY_GAP', gaps.length, gaps.reduce((a, g) => a.plus(d(g.continuityDiff!.toString())), d(0)), gaps[0].periodFrom, `Opening balance does not follow the previous statement (${gaps.map((g) => g.statementRef).join(', ')})`);
      if (pending) add('RECON_AWAITING_APPROVAL', 1, d(pending.difference.toString()), pending.asOfDate, `Reconciliation at ${iso(pending.asOfDate)} awaits approval`);
      else if (anySt && (!lastRec || iso(lastRec.asOfDate) < lastMonthEnd)) add('RECON_OVERDUE', 1, null, lastRec?.asOfDate ?? null, lastRec ? `Last reconciled ${iso(lastRec.asOfDate)}; month end ${lastMonthEnd} is not reconciled` : 'Never reconciled');
    }
    const transfers = await this.prisma.cbTransfer.aggregate({ where: { companyId, status: 'DRAFT' }, _count: { _all: true }, _sum: { amount: true }, _min: { transferDate: true } });
    if (transfers._count._all) out.push({ type: 'DRAFT_TRANSFER', bankAccountId: null, bankAccount: null, count: transfers._count._all, amount: s4(d((transfers._sum.amount ?? 0).toString())), oldest: transfers._min.transferDate ? iso(transfers._min.transferDate) : null, message: 'Transfers between own accounts waiting for approval' });
    return { asOf: todayIso, items: out };
  }
}
