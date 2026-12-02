import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { d, Permission, runwayDays } from '@fintrack/shared';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { CashForecastService } from '../cash/cash-forecast.service';
import { dec, iso, s4 } from '../cash/cash-common';

const HORIZON_WEEKS = 13;

/**
 * Daily liquidity view: book cash by account and currency, what is committed to go out over the next 13 weeks, runs
 * approved but not yet released, and how many days the cash lasts at the committed rate.
 */
@Injectable()
export class LiquidityService {
  constructor(private readonly prisma: PrismaService, private readonly forecast: CashForecastService) {}

  async view(user: AuthUser, companyId: string, asOf?: string) {
    assertScope(user, Permission.CASH_READ, companyId);
    const date = asOf ?? iso(new Date());
    const [company, accounts, f, apRuns, payRuns] = await Promise.all([
      this.prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { baseCurrency: true } }),
      this.prisma.$queryRaw<{ id: string; code: string; name: string; kind: string; currency: string; facility: string | null; balance: Prisma.Decimal }[]>`
        SELECT b.id, b.code, b.name, b.kind::text AS kind, b.currency, f.code AS facility,
               COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
                          WHERE jl.account_id = b.account_id AND jl.currency = b.currency AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${date}::date), 0) AS balance
          FROM cb_bank_accounts b LEFT JOIN facilities f ON f.id = b.facility_id
         WHERE b.company_id = ${companyId}::uuid AND b.active
         ORDER BY b.currency, b.kind, b.code`,
      this.forecast.build(companyId, date, HORIZON_WEEKS),
      this.prisma.paymentRun.findMany({ where: { companyId, status: 'APPROVED' }, include: { items: { select: { amount: true } } } }),
      this.prisma.payRun.findMany({ where: { companyId, status: 'APPROVED' }, include: { items: { select: { amount: true } } } }),
    ]);
    const byCurrency = new Map<string, { currency: string; balance: ReturnType<typeof d>; accounts: number }>();
    for (const a of accounts) {
      const cur = byCurrency.get(a.currency) ?? { currency: a.currency, balance: d(0), accounts: 0 };
      cur.balance = cur.balance.plus(dec(a.balance));
      cur.accounts += 1;
      byCurrency.set(a.currency, cur);
    }
    const cash = byCurrency.get(company.baseCurrency)?.balance ?? d(0);
    const committedOut = f.weeks.reduce((s, w) => s.plus(d(w.totalOut)), d(0));
    const expectedIn = f.weeks.reduce((s, w) => s.plus(d(w.totalIn)), d(0));
    const categories = new Map<string, ReturnType<typeof d>>();
    for (const w of f.weeks) for (const [k, v] of Object.entries(w.outflows)) categories.set(k, (categories.get(k) ?? d(0)).plus(d(v)));
    const awaiting = [
      ...apRuns.map((r) => ({ kind: 'SUPPLIERS', id: r.id, runNo: r.runNo, date: iso(r.paymentDate), currency: r.currency, amount: s4(r.items.reduce((s, i) => s.plus(dec(i.amount)), d(0))) })),
      ...payRuns.map((r) => ({ kind: 'SALARIES', id: r.id, runNo: r.runNo, date: iso(r.payDate), currency: r.currency, amount: s4(r.items.reduce((s, i) => s.plus(dec(i.amount)), d(0))) })),
    ].sort((a, b) => (a.date < b.date ? -1 : 1));
    return {
      asOf: date,
      currency: company.baseCurrency,
      cash: s4(cash),
      accounts: accounts.map((a) => ({ ...a, balance: s4(dec(a.balance)) })),
      byCurrency: [...byCurrency.values()].map((c) => ({ ...c, balance: s4(c.balance) })),
      horizonWeeks: HORIZON_WEEKS,
      committedOut: s4(committedOut),
      committedByCategory: Object.fromEntries([...categories.entries()].sort().map(([k, v]) => [k, s4(v)])),
      expectedIn: s4(expectedIn),
      runwayDays: runwayDays(cash, committedOut, HORIZON_WEEKS * 7),
      lowest: f.lowest,
      weeks: f.weeks.map((w) => ({ week: w.week, from: w.from, to: w.to, totalIn: w.totalIn, totalOut: w.totalOut, closing: w.closing })),
      awaitingRelease: awaiting,
    };
  }
}
