import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { buildCashFlow, CashFlowAccount, CashFlowClass, d, Decimal, defaultCashFlowClass, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';

export interface StatementRow { accountId: string; code: string; name: string; current: string; comparative: string; variance: string }
export interface StatementSection { type: string; title: string; rows: StatementRow[]; total: { current: string; comparative: string; variance: string } }

const DAY = 86_400_000;
const iso = (t: number | Date) => new Date(t).toISOString().slice(0, 10);
const ms = (s: string) => Date.parse(`${s}T00:00:00Z`);
const f2 = (v: Decimal) => v.toFixed(4);
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Last day of the month before the one containing `date`. */
export const priorMonthEnd = (date: string) => iso(ms(date.slice(0, 8) + '01') - DAY);

/** The comparative range: the previous calendar month when the range is one whole month, else the same number of days just before. */
export function comparativeRange(from: string, to: string): { from: string; to: string } {
  const monthEnd = iso(ms(iso(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 1))) - DAY);
  if (from.endsWith('-01') && to === monthEnd && from.slice(0, 7) === to.slice(0, 7)) {
    const prevEnd = iso(ms(from) - DAY);
    return { from: prevEnd.slice(0, 8) + '01', to: prevEnd };
  }
  const days = Math.round((ms(to) - ms(from)) / DAY) + 1;
  return { from: iso(ms(from) - days * DAY), to: iso(ms(from) - DAY) };
}

/**
 * Financial statements from the general ledger in base currency (A-CLOSE-05). Posted and reversed journals both count
 * (a reversal is its own journal). The income statement can be cut by facility; the balance sheet is company-wide.
 * There is no year-end closing entry yet, so the balance sheet shows the accumulated surplus that has not been
 * transferred to retained earnings as its own equity line.
 */
@Injectable()
export class StatementsService {
  constructor(private readonly prisma: PrismaService) {}

  async incomeStatement(user: AuthUser, q: { companyId: string; from?: string; to?: string; periodId?: string; facilityId?: string; compareFrom?: string; compareTo?: string }) {
    assertScope(user, Permission.REPORT_READ, q.companyId, q.facilityId);
    let { from, to } = q;
    let periodCode: string | null = null;
    let cmp: { from: string; to: string } | null = q.compareFrom && q.compareTo ? { from: q.compareFrom, to: q.compareTo } : null;
    if (q.periodId) {
      const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: q.periodId } });
      if (!p || p.companyId !== q.companyId) throw NotFound('Period', q.periodId);
      from = iso(p.startDate);
      to = iso(p.endDate);
      periodCode = p.code;
      if (!cmp) {
        const prev = await this.prisma.fiscalPeriod.findFirst({ where: { companyId: q.companyId, endDate: { lt: p.startDate } }, orderBy: { endDate: 'desc' } });
        if (prev) cmp = { from: iso(prev.startDate), to: iso(prev.endDate) };
      }
    }
    if (!from || !to || !ISO.test(from) || !ISO.test(to)) throw new DomainError('VALIDATION', 'Give a period or from and to dates (YYYY-MM-DD)', 400);
    if (to < from) throw new DomainError('VALIDATION', 'The period ends before it starts', 422);
    cmp ??= comparativeRange(from, to);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: q.companyId }, select: { baseCurrency: true, name: true } });
    const facility = q.facilityId ? await this.prisma.facility.findUnique({ where: { id: q.facilityId }, select: { id: true, name: true, companyId: true } }) : null;
    if (q.facilityId && (!facility || facility.companyId !== q.companyId)) throw NotFound('Facility', q.facilityId);

    const rows = await this.prisma.$queryRaw<{ id: string; code: string; name: string; type: string; cur: string; cmp: string }[]>`
      SELECT a.id, a.code, a.name, a.type::text AS type,
             COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date BETWEEN ${from}::date AND ${to}::date), 0)::text AS cur,
             COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date BETWEEN ${cmp.from}::date AND ${cmp.to}::date), 0)::text AS cmp
        FROM journal_lines jl
        JOIN journals j ON j.id = jl.journal_id
        JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = ${q.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND a.type IN ('REVENUE', 'EXPENSE')
         AND (j.journal_date BETWEEN ${from}::date AND ${to}::date OR j.journal_date BETWEEN ${cmp.from}::date AND ${cmp.to}::date)
         ${q.facilityId ? Prisma.sql`AND jl.facility_id = ${q.facilityId}::uuid` : Prisma.empty}
       GROUP BY a.id, a.code, a.name, a.type
       ORDER BY a.code`;
    const revenue = section('REVENUE', 'Revenue', rows, -1);
    const expenses = section('EXPENSE', 'Expenses', rows, 1);
    const surplus = diff(revenue.total, expenses.total);
    return {
      companyName: company.name,
      currency: company.baseCurrency,
      facility: facility ? { id: facility.id, name: facility.name } : null,
      periodCode,
      from,
      to,
      compareFrom: cmp.from,
      compareTo: cmp.to,
      sections: [revenue, expenses],
      surplus,
    };
  }

  /**
   * Cash flow statement, indirect method (increment 24): the surplus, non-cash items added back, working capital
   * movements, then investing and financing, tying to the movement in cash and cash equivalents over the range.
   */
  async cashFlow(user: AuthUser, q: { companyId: string; from?: string; to?: string; periodId?: string; compareFrom?: string; compareTo?: string }) {
    assertScope(user, Permission.REPORT_READ, q.companyId);
    let { from, to } = q;
    let periodCode: string | null = null;
    let cmp: { from: string; to: string } | null = q.compareFrom && q.compareTo ? { from: q.compareFrom, to: q.compareTo } : null;
    if (q.periodId) {
      const p = await this.prisma.fiscalPeriod.findUnique({ where: { id: q.periodId } });
      if (!p || p.companyId !== q.companyId) throw NotFound('Period', q.periodId);
      from = iso(p.startDate);
      to = iso(p.endDate);
      periodCode = p.code;
    }
    if (!from || !to || !ISO.test(from) || !ISO.test(to)) throw new DomainError('VALIDATION', 'Give a period or from and to dates (YYYY-MM-DD)', 400);
    if (to < from) throw new DomainError('VALIDATION', 'The period ends before it starts', 422);
    cmp ??= comparativeRange(from, to);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: q.companyId }, select: { baseCurrency: true, name: true } });
    const classes = await cashFlowClasses(this.prisma, q.companyId);
    const build = async (f: string, t: string) => {
      const rows = await this.prisma.$queryRaw<{ id: string; mv: string; op: string; fx: string }[]>`
        SELECT jl.account_id AS id,
               COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date BETWEEN ${f}::date AND ${t}::date), 0)::text AS mv,
               COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date < ${f}::date), 0)::text AS op,
               COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date BETWEEN ${f}::date AND ${t}::date AND jl.debit = 0 AND jl.credit = 0), 0)::text AS fx
          FROM journal_lines jl
          JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = ${q.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${t}::date
         GROUP BY jl.account_id`;
      const byId = new Map(rows.map((r) => [r.id, r]));
      const accounts: CashFlowAccount[] = classes
        .filter((a) => byId.has(a.id))
        .map((a) => ({ accountId: a.id, code: a.code, name: a.name, type: a.type, cls: a.cls, movement: byId.get(a.id)!.mv, opening: byId.get(a.id)!.op, fxMovement: a.cls === 'CASH' ? byId.get(a.id)!.fx : '0' }));
      return buildCashFlow(accounts);
    };
    const [current, comparative] = await Promise.all([build(from, to), build(cmp.from, cmp.to)]);
    return { companyName: company.name, currency: company.baseCurrency, periodCode, from, to, compareFrom: cmp.from, compareTo: cmp.to, current, comparative, ties: d(current.difference).isZero() };
  }

  async cashFlowClasses(user: AuthUser, companyId: string) {
    assertScope(user, Permission.REPORT_READ, companyId);
    const rows = (await cashFlowClasses(this.prisma, companyId)).filter((a) => a.type !== 'REVENUE' && a.type !== 'EXPENSE').sort((a, b) => a.code.localeCompare(b.code));
    return rows.map((a) => ({ accountId: a.id, code: a.code, name: a.name, type: a.type, controlType: a.controlType, set: a.cashFlowClass, derived: a.derived, cls: a.cls }));
  }

  async balanceSheet(user: AuthUser, q: { companyId: string; asOf: string; compareAsOf?: string }) {
    assertScope(user, Permission.REPORT_READ, q.companyId);
    if (!ISO.test(q.asOf) || (q.compareAsOf && !ISO.test(q.compareAsOf))) throw new DomainError('VALIDATION', 'Dates must be YYYY-MM-DD', 400);
    const compareAsOf = q.compareAsOf ?? priorMonthEnd(q.asOf);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: q.companyId }, select: { baseCurrency: true, name: true } });
    const rows = await this.prisma.$queryRaw<{ id: string; code: string; name: string; type: string; cur: string; cmp: string }[]>`
      SELECT a.id, a.code, a.name, a.type::text AS type,
             COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date <= ${q.asOf}::date), 0)::text AS cur,
             COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE j.journal_date <= ${compareAsOf}::date), 0)::text AS cmp
        FROM journal_lines jl
        JOIN journals j ON j.id = jl.journal_id
        JOIN accounts a ON a.id = jl.account_id
       WHERE j.company_id = ${q.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED')
         AND j.journal_date <= GREATEST(${q.asOf}::date, ${compareAsOf}::date)
       GROUP BY a.id, a.code, a.name, a.type
       ORDER BY a.code`;
    const assets = section('ASSET', 'Assets', rows, 1);
    const liabilities = section('LIABILITY', 'Liabilities', rows, -1);
    const equity = section('EQUITY', 'Equity', rows, -1);
    // Revenue less expenses to date, not yet closed to retained earnings.
    const pl = rows.filter((r) => r.type === 'REVENUE' || r.type === 'EXPENSE');
    const cur = pl.reduce((a, r) => a.minus(d(r.cur)), d(0));
    const cmpV = pl.reduce((a, r) => a.minus(d(r.cmp)), d(0));
    if (!cur.isZero() || !cmpV.isZero()) {
      equity.rows.push({ accountId: 'SURPLUS', code: '', name: 'Accumulated surplus not yet closed to retained earnings', current: f2(cur), comparative: f2(cmpV), variance: f2(cur.minus(cmpV)) });
      equity.total = { current: f2(d(equity.total.current).plus(cur)), comparative: f2(d(equity.total.comparative).plus(cmpV)), variance: f2(d(equity.total.variance).plus(cur.minus(cmpV))) };
    }
    const liabEq = { current: f2(d(liabilities.total.current).plus(d(equity.total.current))), comparative: f2(d(liabilities.total.comparative).plus(d(equity.total.comparative))), variance: '' };
    liabEq.variance = f2(d(liabEq.current).minus(d(liabEq.comparative)));
    return {
      companyName: company.name,
      currency: company.baseCurrency,
      asOf: q.asOf,
      compareAsOf,
      sections: [assets, liabilities, equity],
      totalAssets: assets.total,
      totalLiabilitiesAndEquity: liabEq,
      balanced: d(assets.total.current).eq(d(liabEq.current)) && d(assets.total.comparative).eq(d(liabEq.comparative)),
      difference: f2(d(assets.total.current).minus(d(liabEq.current))),
    };
  }
}

/** Each account's cash flow class: its own setting, else the default from how the account is used (A-GOV-05). */
export async function cashFlowClasses(db: PrismaService, companyId: string) {
  const [accounts, floats, cats] = await Promise.all([
    db.account.findMany({ where: { companyId }, select: { id: true, code: true, name: true, type: true, controlType: true, cashFlowClass: true } }),
    db.pettyCashFloat.findMany({ where: { companyId }, select: { accountId: true } }),
    db.assetCategory.findMany({ where: { companyId }, select: { costAccountId: true, accumAccountId: true } }),
  ]);
  const cash = new Set(floats.map((f) => f.accountId));
  const cost = new Set(cats.map((c) => c.costAccountId));
  const accum = new Set(cats.map((c) => c.accumAccountId));
  return accounts.map((a) => ({
    ...a,
    derived: defaultCashFlowClass({ type: a.type, controlType: a.controlType, isCashAccount: cash.has(a.id), isAssetCost: cost.has(a.id), isAccumulatedDepreciation: accum.has(a.id) }),
    cls: (a.cashFlowClass ?? defaultCashFlowClass({ type: a.type, controlType: a.controlType, isCashAccount: cash.has(a.id), isAssetCost: cost.has(a.id), isAccumulatedDepreciation: accum.has(a.id) })) as CashFlowClass,
  }));
}

function section(type: string, title: string, rows: { id: string; code: string; name: string; type: string; cur: string; cmp: string }[], sign: 1 | -1): StatementSection {
  const mine = rows
    .filter((r) => r.type === type)
    .map((r) => ({ accountId: r.id, code: r.code, name: r.name, c: d(r.cur).mul(sign), p: d(r.cmp).mul(sign) }))
    .filter((r) => !r.c.isZero() || !r.p.isZero());
  const c = mine.reduce((a, r) => a.plus(r.c), d(0));
  const p = mine.reduce((a, r) => a.plus(r.p), d(0));
  return {
    type,
    title,
    rows: mine.map((r) => ({ accountId: r.accountId, code: r.code, name: r.name, current: f2(r.c), comparative: f2(r.p), variance: f2(r.c.minus(r.p)) })),
    total: { current: f2(c), comparative: f2(p), variance: f2(c.minus(p)) },
  };
}

function diff(a: StatementSection['total'], b: StatementSection['total']) {
  return { current: f2(d(a.current).minus(d(b.current))), comparative: f2(d(a.comparative).minus(d(b.comparative))), variance: f2(d(a.variance).minus(d(b.variance))) };
}
