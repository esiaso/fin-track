import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission, positionFigures } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';
import { approvedBudgetFor, dec, NOT_ACCRUAL, resolveExpenseKey, s4, voteHeadFigures, VoteHeadFigures } from './budgets-common';

const fmt = (f: VoteHeadFigures) => {
  const p = positionFigures(f);
  return {
    original: s4(f.original),
    revisions: s4(f.revisions),
    current: s4(p.current),
    preCommitted: s4(f.preCommitted),
    committed: s4(f.committed),
    receivedNotInvoiced: s4(f.receivedNotInvoiced),
    actual: s4(f.actual),
    consumed: s4(p.consumed),
    available: s4(p.available),
    utilisation: p.utilisation ? p.utilisation.toDecimalPlaces(4).toFixed(4) : null,
    allocated: s4(f.allocated),
    /** Earmarked receipts not yet spent (allocations - actual). Memo only; not a bank balance. */
    fundedBalance: s4(f.allocated.minus(f.actual)),
  };
};

/** Budget versus commitment versus actual, drill-down by vote head, and the funds check SupplyTrack users run. */
@Injectable()
export class BudgetReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private async budget(user: AuthUser, budgetId: string) {
    const b = await this.prisma.budget.findUnique({ where: { id: budgetId } });
    if (!b) throw NotFound('Budget', budgetId);
    assertScope(user, Permission.BUDGET_READ, b.companyId);
    return b;
  }

  /**
   * Per vote head: appropriation, encumbrances, actuals, available and allocations; totals; plus figures kept
   * deliberately separate: GL actual on expense accounts not mapped to any vote head, unassigned commitments and
   * the bank (cash) balance per the GL.
   */
  async position(user: AuthUser, budgetId: string) {
    const b = await this.budget(user, budgetId);
    const [figs, heads] = await Promise.all([
      this.prisma.tx((tx) => voteHeadFigures(tx, b)),
      this.prisma.voteHead.findMany({ where: { companyId: b.companyId }, select: { id: true, code: true, name: true, parentId: true, facilityId: true, active: true } }),
    ]);
    const hm = new Map(heads.map((h) => [h.id, h]));
    const rows = figs
      .filter((f) => !f.original.isZero() || !f.revisions.isZero() || !f.preCommitted.isZero() || !f.committed.isZero() || !f.receivedNotInvoiced.isZero() || !f.actual.isZero() || !f.allocated.isZero() || hm.get(f.voteHeadId)?.active)
      .map((f) => ({ voteHeadId: f.voteHeadId, ...hm.get(f.voteHeadId)!, ...fmt(f), overBudget: positionFigures(f).available.lt(0) }))
      .sort((a, b2) => a.code.localeCompare(b2.code));
    const sum = (k: keyof VoteHeadFigures) => figs.reduce((a, f) => a.plus(f[k] as Decimal), d(0));
    const totals = fmt({ voteHeadId: 'TOTAL', original: sum('original'), revisions: sum('revisions'), preCommitted: sum('preCommitted'), committed: sum('committed'), receivedNotInvoiced: sum('receivedNotInvoiced'), actual: sum('actual'), allocated: sum('allocated') });

    const [unmapped] = await this.prisma.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(jl.base_debit - jl.base_credit), 0)::text AS total
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = ${b.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND a.type = 'EXPENSE'
         AND j.journal_date BETWEEN ${b.startDate}::date AND ${b.endDate}::date ${NOT_ACCRUAL}
         AND NOT EXISTS (SELECT 1 FROM bg_vote_head_accounts m WHERE m.company_id = j.company_id AND m.account_id = jl.account_id AND (m.facility_id IS NULL OR m.facility_id = jl.facility_id))`;
    const [unassigned] = await this.prisma.$queryRaw<{ total: string; n: number; unconverted: number }[]>`
      SELECT COALESCE(SUM(ROUND((amount - relieved - released) * fx_rate, 4)), 0)::text AS total, COUNT(*)::int AS n,
             COUNT(*) FILTER (WHERE fx_rate IS NULL)::int AS unconverted
        FROM bg_commitments
       WHERE company_id = ${b.companyId}::uuid AND status = 'OPEN' AND (vote_head_id IS NULL OR fx_rate IS NULL)`;
    const [bank] = await this.prisma.$queryRaw<{ total: string }[]>`
      SELECT COALESCE(SUM(jl.base_debit - jl.base_credit), 0)::text AS total
        FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = ${b.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND a.control_type = 'BANK' AND j.journal_date <= ${b.endDate}::date`;
    const exceptions = await this.prisma.commitment.count({ where: { companyId: b.companyId, status: 'OPEN', exception: { not: null }, exceptionAckAt: null } });
    return {
      budget: b,
      rows,
      totals,
      outsideBudget: { unmappedActual: s4(d(unmapped.total)), unassignedCommitments: s4(d(unassigned.total)), unassignedCount: unassigned.n, unconvertedCount: unassigned.unconverted },
      bankCash: s4(d(bank.total)),
      openExceptions: exceptions,
    };
  }

  /** Drill-down for one vote head: appropriation history, encumbrances, GL lines and allocations. */
  async voteHead(user: AuthUser, budgetId: string, voteHeadId: string) {
    const b = await this.budget(user, budgetId);
    const vh = await this.prisma.voteHead.findUnique({ where: { id: voteHeadId }, include: { accounts: true } });
    if (!vh || vh.companyId !== b.companyId) throw NotFound('Vote head', voteHeadId);
    const [[f], line, revisions, commitments, actuals, allocations] = await Promise.all([
      this.prisma.tx((tx) => voteHeadFigures(tx, b, [voteHeadId])),
      this.prisma.budgetLine.findUnique({ where: { budgetId_voteHeadId: { budgetId, voteHeadId } } }),
      this.prisma.budgetRevisionLine.findMany({ where: { voteHeadId, revision: { budgetId } }, include: { revision: true }, orderBy: { revision: { createdAt: 'asc' } } }),
      this.prisma.commitment.findMany({ where: { companyId: b.companyId, voteHeadId, commitDate: { gte: b.startDate, lte: b.endDate } }, orderBy: { commitDate: 'desc' }, take: 300 }),
      this.prisma.$queryRaw<{ journal_id: string; journal_no: string | null; journal_date: Date; source_entity_type: string | null; description: string; account_code: string; account_name: string; amount: string }[]>`
        SELECT j.id AS journal_id, j.journal_no, j.journal_date, j.source_entity_type, COALESCE(jl.description, j.description) AS description,
               a.code AS account_code, a.name AS account_name, (jl.base_debit - jl.base_credit)::text AS amount
          FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
          JOIN LATERAL (SELECT vote_head_id FROM bg_vote_head_accounts x WHERE x.company_id = j.company_id AND x.account_id = jl.account_id
                         AND (x.facility_id IS NULL OR x.facility_id = jl.facility_id) ORDER BY x.facility_id NULLS LAST LIMIT 1) m ON TRUE
         WHERE j.company_id = ${b.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND m.vote_head_id = ${voteHeadId}::uuid
           AND j.journal_date BETWEEN ${b.startDate}::date AND ${b.endDate}::date ${NOT_ACCRUAL}
         ORDER BY j.journal_date DESC, j.journal_no DESC LIMIT 300`,
      this.prisma.bgAllocationLine.findMany({ where: { voteHeadId, run: { status: 'APPROVED' } }, include: { run: { select: { runNo: true, approvedAt: true } } }, orderBy: { run: { approvedAt: 'desc' } }, take: 300 }),
    ]);
    const accounts = await this.prisma.account.findMany({ where: { id: { in: vh.accounts.map((m) => m.accountId) } }, select: { id: true, code: true, name: true } });
    const am = new Map(accounts.map((a) => [a.id, a]));
    return {
      budget: { id: b.id, name: b.name, fiscalYear: b.fiscalYear, status: b.status },
      voteHead: { ...vh, accounts: vh.accounts.map((m) => ({ ...m, account: am.get(m.accountId) })) },
      figures: f ? fmt(f) : null,
      appropriation: { original: s4(dec(line?.original)), revisions: revisions.map((r) => ({ revNo: r.revision.revNo, kind: r.revision.kind, status: r.revision.status, reason: r.revision.reason, amount: r.amount.toString(), effectiveDate: r.revision.effectiveDate })) },
      commitments: commitments.map((c) => ({ ...c, open: s4(dec(c.amount).minus(dec(c.relieved)).minus(dec(c.released))) })),
      actuals,
      // one row per run, method and service line (the run itself keeps the per-payer/facility detail)
      allocations: [
        ...allocations
          .reduce((m, a) => {
            const k = `${a.run.runNo}|${a.method}|${a.serviceLine ?? ''}`;
            const cur = m.get(k);
            if (cur) cur.amount = cur.amount.plus(dec(a.amount));
            else m.set(k, { runNo: a.run.runNo, approvedAt: a.run.approvedAt, method: a.method, serviceLine: a.serviceLine, amount: dec(a.amount), note: a.method === 'MANUAL' ? a.note : null });
            return m;
          }, new Map<string, { runNo: string; approvedAt: Date | null; method: string; serviceLine: string | null; amount: Decimal; note: string | null }>())
          .values(),
      ].map((a) => ({ ...a, payerId: null, amount: s4(a.amount) })),
    };
  }

  /** Is there budget for a proposed spend? Resolves the vote head from an expense key unless given. */
  async fundsCheck(user: AuthUser, q: { companyId: string; facilityId?: string; voteHeadId?: string; expenseKey?: string; amount: string; date?: string }) {
    assertScope(user, Permission.BUDGET_READ, q.companyId);
    const date = new Date(q.date ?? new Date().toISOString().slice(0, 10));
    return this.prisma.tx(async (tx) => {
      let voteHeadId = q.voteHeadId ?? null;
      if (!voteHeadId) voteHeadId = (await resolveExpenseKey(tx, q.companyId, q.expenseKey, q.facilityId ?? null)).voteHeadId;
      if (!voteHeadId) return { sufficient: false, reason: 'UNMAPPED', message: 'The expense code is not mapped to a vote head' };
      const vh = await tx.voteHead.findUniqueOrThrow({ where: { id: voteHeadId } });
      if (vh.companyId !== q.companyId) throw new DomainError('VALIDATION', 'Vote head is not in this company', 422);
      const budget = await approvedBudgetFor(tx, q.companyId, date);
      if (!budget) return { sufficient: false, reason: 'NO_BUDGET', message: `No approved budget covers ${date.toISOString().slice(0, 10)}`, voteHead: { id: vh.id, code: vh.code, name: vh.name } };
      const [f] = await voteHeadFigures(tx, budget, [voteHeadId]);
      const p = positionFigures(f);
      const amount = d(q.amount);
      const sufficient = p.available.gte(amount);
      return {
        sufficient,
        reason: sufficient ? 'OK' : 'INSUFFICIENT',
        message: sufficient ? 'Within available budget' : `Short by ${s4(amount.minus(p.available))}`,
        voteHead: { id: vh.id, code: vh.code, name: vh.name },
        budget: { id: budget.id, name: budget.name, fiscalYear: budget.fiscalYear },
        requested: s4(amount),
        ...fmt(f),
        availableAfter: s4(p.available.minus(amount)),
      };
    });
  }
}
