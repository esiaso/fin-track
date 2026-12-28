import { Injectable } from '@nestjs/common';
import { d, Decimal, Permission } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError } from '../common/errors';
import { ReceivablesService } from '../ar/receivables.service';
import { ApService } from '../ap/ap.service';
import { FindingsService } from './findings.service';
import { SourcesService } from './sources.service';
import { addMonths, iso, monthEnd, reach, s4, today } from './intelligence-common';

const pct = (part: Decimal, whole: Decimal) => (whole.gt(0) ? part.div(whole).times(100).toFixed(1) : null);
/** Receivables split debt over 90 days in two; the dashboard shows one bucket for both ledgers. */
const BUCKETS: Record<string, string[]> = { current: ['current'], d1_30: ['d1_30'], d31_60: ['d31_60'], d61_90: ['d61_90'], over_90: ['d91_180', 'd180_plus', 'd90_plus'] };
const NAMES = Object.keys(BUCKETS);
const bucket = (r: Record<string, string>, name: string) => BUCKETS[name].reduce((s, k) => s.plus(r[k] ?? 0), d(0));

/**
 * The dashboard's official figures come straight from the ledger and sub-ledgers when the page is opened. Only the
 * parts marked as forecasts come from the last analysis. A section a person may not read is null.
 */
@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService, private readonly findings: FindingsService, private readonly sources: SourcesService, private readonly ar: ReceivablesService, private readonly ap: ApService) {}

  async view(user: AuthUser, companyId: string, month?: string) {
    assertScope(user, Permission.INTELLIGENCE_READ, companyId);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new DomainError('VALIDATION', 'month must look like 2026-11', 400);
    const company = await this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } });
    const currency = company.baseCurrency;
    // Company-wide figures need company-wide permission; people limited to a facility still see their findings.
    const may = (p: Permission) => reach(user, p, companyId) === null;
    const lastRun = await this.prisma.fiRun.findFirst({ where: { companyId, status: { in: ['SUCCEEDED', 'PARTIAL'] } }, orderBy: { createdAt: 'desc' }, select: { runNo: true, asOf: true, status: true, finishedAt: true } });
    const period = month ?? (lastRun ? iso(lastRun.asOf).slice(0, 7) : await this.latestMonth(companyId));
    const asOf = [monthEnd(`${period}-01`), today()].sort()[0];
    const [performance, cash, budget, receivables, payables, collections, findings] = await Promise.all([
      may(Permission.REPORT_READ) && may(Permission.LEDGER_READ) ? this.performance(companyId, period) : null,
      may(Permission.CASH_READ) ? this.forecast(companyId, 'CASH_FLOW') : null,
      may(Permission.BUDGET_READ) ? this.forecast(companyId, 'BUDGET') : null,
      may(Permission.AR_READ) ? this.receivables(user, companyId, currency) : null,
      may(Permission.AP_READ) ? this.payables(user, companyId, currency) : null,
      may(Permission.AR_READ) ? this.sources.collections(this.prisma, companyId, asOf) : null,
      this.findings.summary(user, companyId),
    ]);
    return {
      currency, period, lastRun: lastRun && { ...lastRun, asOf: iso(lastRun.asOf) }, performance, cash, budget, receivables, payables,
      collections: collections?.map((c) => ({ ...c, rate: pct(d(c.collected), d(c.billed)) })) ?? null, findings,
    };
  }

  private async latestMonth(companyId: string) {
    const [r] = await this.prisma.$queryRaw<{ m: string | null }[]>`
      SELECT to_char(MAX(j.journal_date), 'YYYY-MM') AS m FROM journals j WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${today()}::date`;
    return r.m ?? today().slice(0, 7);
  }

  /** Revenue and expenditure by month, and by department for the chosen month, in base currency from the ledger. */
  private async performance(companyId: string, period: string) {
    const from = addMonths(`${period}-01`, -11);
    const to = monthEnd(`${period}-01`);
    const [monthly, departments] = await Promise.all([
      this.prisma.$queryRaw<{ period: string; revenue: string; expenditure: string }[]>`
        SELECT to_char(m, 'YYYY-MM') AS period, COALESCE(x.revenue, 0)::text AS revenue, COALESCE(x.expenditure, 0)::text AS expenditure
          FROM generate_series(${from}::date, ${to}::date, interval '1 month') m
          LEFT JOIN (SELECT date_trunc('month', j.journal_date)::date AS mm, SUM(jl.base_credit - jl.base_debit) FILTER (WHERE a.type = 'REVENUE') AS revenue, SUM(jl.base_debit - jl.base_credit) FILTER (WHERE a.type = 'EXPENSE') AS expenditure
                       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
                      WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND a.type IN ('REVENUE', 'EXPENSE') AND j.journal_date BETWEEN ${from}::date AND ${to}::date GROUP BY 1) x ON x.mm = m::date
         ORDER BY m`,
      this.prisma.$queryRaw<{ facility: string | null; department: string | null; revenue: string; expenditure: string }[]>`
        SELECT f.name AS facility, dp.name AS department, COALESCE(SUM(jl.base_credit - jl.base_debit) FILTER (WHERE a.type = 'REVENUE'), 0)::text AS revenue, COALESCE(SUM(jl.base_debit - jl.base_credit) FILTER (WHERE a.type = 'EXPENSE'), 0)::text AS expenditure
          FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id JOIN accounts a ON a.id = jl.account_id
          LEFT JOIN facilities f ON f.id = jl.facility_id LEFT JOIN departments dp ON dp.id = jl.department_id
         WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND a.type IN ('REVENUE', 'EXPENSE') AND j.journal_date BETWEEN ${`${period}-01`}::date AND ${to}::date
         GROUP BY f.name, dp.name ORDER BY SUM(jl.base_debit + jl.base_credit) DESC`,
    ]);
    const months = monthly.map((m) => ({ ...m, surplus: s4(d(m.revenue).minus(m.expenditure)) }));
    const now = months[months.length - 1];
    const before = months[months.length - 2];
    const change = (a: string, b: string) => (d(b).isZero() ? null : d(a).minus(b).div(d(b).abs()).times(100).toFixed(1));
    return {
      months, revenue: now.revenue, expenditure: now.expenditure, surplus: now.surplus, margin: pct(d(now.surplus), d(now.revenue)),
      revenueChange: change(now.revenue, before.revenue), expenditureChange: change(now.expenditure, before.expenditure),
      departments: departments.map((x) => ({ ...x, surplus: s4(d(x.revenue).minus(x.expenditure)) })),
    };
  }

  private async forecast(companyId: string, kind: 'CASH_FLOW' | 'BUDGET') {
    const f = await this.prisma.fiForecast.findFirst({ where: { companyId, kind }, orderBy: { createdAt: 'desc' } });
    return f && { asOf: iso(f.asOf), currency: f.currency, data: f.data };
  }

  private async receivables(user: AuthUser, companyId: string, currency: string) {
    const all = (await this.ar.ageing(user, companyId, today())) as unknown as (Record<string, string> & { payer: { id: string; name: string } | null })[];
    const rows = all.filter((r) => r.currency === currency);
    const late = (r: Record<string, string>) => NAMES.slice(1).reduce((s, b) => s.plus(bucket(r, b)), d(0));
    return {
      ...totals(rows), otherCurrencies: all.length - rows.length,
      // Largest overdue first, older debt counting for more: who to call.
      priority: rows.filter((r) => r.payer && late(r).gt(0)).sort((a, b) => weight(b).comparedTo(weight(a))).slice(0, 6).map((r) => ({ name: r.payer!.name, overdue: s4(late(r)), over90: s4(bucket(r, 'over_90')), total: r.total })),
    };
  }

  private async payables(user: AuthUser, companyId: string, currency: string) {
    const all = (await this.ap.ageing(user, companyId, today())) as unknown as Record<string, string>[];
    const rows = all.filter((r) => r.currency === currency);
    const upcoming = await this.prisma.$queryRaw<{ id: string; invoice: string; supplier: string; due: Date; open: string }[]>`
      SELECT i.id, i.invoice_number AS invoice, s.name AS supplier, i.due_date AS due, (i.total - i.withholding_amount - (i.retention_amount - i.retention_released) - i.amount_settled)::text AS open
        FROM ap_invoices i JOIN suppliers s ON s.id = i.supplier_id
       WHERE i.company_id = ${companyId}::uuid AND i.currency = ${currency} AND i.kind IN ('INVOICE', 'PREPAYMENT') AND i.status IN ('POSTED', 'PARTIALLY_SETTLED') AND i.control_state = 'NONE'
         AND (i.total - i.withholding_amount - (i.retention_amount - i.retention_released) - i.amount_settled) > 0
       ORDER BY 5::numeric DESC LIMIT 6`;
    return { ...totals(rows), otherCurrencies: all.length - rows.length, largest: upcoming.map((u) => ({ ...u, due: iso(u.due), open: s4(d(u.open)) })) };
  }
}

const weight = (r: Record<string, string>) => NAMES.reduce((s, b, i) => s.plus(bucket(r, b).times(i)), d(0));
function totals(rows: Record<string, string>[]) {
  const sum = (f: (r: Record<string, string>) => Decimal) => s4(rows.reduce((s, r) => s.plus(f(r)), d(0)));
  return { buckets: Object.fromEntries(NAMES.map((b) => [b, sum((r) => bucket(r, b))])), total: sum((r) => d(r.total)) };
}
