'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight, Scale, SearchCheck } from 'lucide-react';
import { FINDING_CATEGORY_LABEL } from '@fintrack/shared';
import { api, BudgetForecastRow, IntelligenceDashboard } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { AgeingBars, LiquidityChart, MonthlyPair } from '@/components/intelligence/charts';
import { confidence, monthName, RISK_LABEL, STATUS_LABEL, statusTone } from '@/components/intelligence/shared';
import { formatAmount, formatDate } from '@/lib/utils';

const BUDGET_STATUS: Record<string, string> = { OVER: 'Over budget', LIKELY_OVER: 'Likely to go over', ON_TRACK: 'On track', UNDERUSED: 'Underused', NO_BUDGET: 'No budget', TOO_EARLY: 'Too early to say' };
const BUDGET_ORDER = Object.keys(BUDGET_STATUS);
const change = (v: string | null) => (v === null ? 'no month before to compare' : `${Number(v) > 0 ? '+' : ''}${v}% on the month before`);
const link = 'font-medium text-primary hover:underline dark:text-primary-light';
/** Spent, ordered or requested, as the budget page counts it. */
const taken = (r: BudgetForecastRow) => Number(r.appropriation) - Number(r.available);
const used = (r: BudgetForecastRow) => (Number(r.appropriation) > 0 ? (taken(r) / Number(r.appropriation)) * 100 : null);
const others = (n: number) => `${n === 1 ? 'One balance' : `${n} balances`} in other currencies ${n === 1 ? 'is' : 'are'} not in these totals.`;

export default function IntelligencePage() {
  const { companyId } = useCompany();
  const [month, setMonth] = useState('');
  const q = useQuery({ queryKey: ['intelligence', companyId, month], enabled: !!companyId, queryFn: () => api<IntelligenceDashboard>(`/intelligence/dashboard?companyId=${companyId}${month ? `&month=${month}` : ''}`) });
  const d = q.data;
  const p = d?.performance;
  const ccy = d?.currency ?? 'KES';
  const open = d?.findings.byRisk.reduce((a, r) => a + r.n, 0) ?? 0;
  const serious = d?.findings.byRisk.filter((r) => r.risk === 'HIGH' || r.risk === 'CRITICAL').reduce((a, r) => a + r.n, 0) ?? 0;
  const weeks = d?.cash?.data.weeks ?? [];
  const lowest = weeks.length ? weeks.reduce((a, w) => (Number(w.closing_expected) < Number(a.closing_expected) ? w : a)) : null;
  const budget = [...(d?.budget?.data.rows ?? [])].sort((a, b) => BUDGET_ORDER.indexOf(a.status) - BUDGET_ORDER.indexOf(b.status) || Number(b.forecast) - Number(a.forecast));
  return (
    <>
      <PageTitle title="Finance intelligence" crumbs={[{ label: 'Finance intelligence' }]} action={
        <label className="flex items-center gap-2 text-sm text-dark-5 dark:text-dark-6">Month<input type="month" className="input w-auto" value={month || d?.period || ''} onChange={(e) => setMonth(e.target.value)} /></label>
      } />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {d && (
        <p className="mb-4 text-sm text-dark-5 dark:text-dark-6">
          Amounts come from the ledger and sub-ledgers as they stand now. Forecasts and findings come from {d.lastRun ? <>the analysis of {formatDate(d.lastRun.asOf)} (<Link className={link} href="/intelligence/runs">{d.lastRun.runNo}</Link>)</> : <>an analysis, and <Link className={link} href="/intelligence/runs">none has finished yet</Link></>}.
        </p>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        {p && <Stat icon={ArrowDownLeft} tone="#0B65B9" label={`Revenue, ${monthName(d.period)}`} value={formatAmount(p.revenue, ccy)} hint={change(p.revenueChange)} />}
        {p && <Stat icon={ArrowUpRight} tone="#BE185D" label={`Expenditure, ${monthName(d.period)}`} value={formatAmount(p.expenditure, ccy)} hint={change(p.expenditureChange)} />}
        {p && <Stat icon={Scale} tone={Number(p.surplus) < 0 ? '#F23030' : '#22AD5C'} label={Number(p.surplus) < 0 ? 'Operating deficit' : 'Operating surplus'} value={formatAmount(p.surplus, ccy)} hint={p.margin === null ? undefined : `operating margin ${p.margin}%`} />}
        <Stat icon={SearchCheck} tone={serious ? '#F59E0B' : '#22AD5C'} label="Findings not closed" value={d ? String(open) : '—'} hint={d ? `${serious} high or critical` : undefined} />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12">
          <CardHeader title="Findings to look at first" subtitle="Ordered by risk, then by the amount involved" action={<Link className={`text-sm ${link}`} href="/intelligence/findings">All findings</Link>} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Finding</TH><TH>Period</TH><TH>Department or cost centre</TH><TH className="text-right">Exposure</TH><TH>Risk</TH><TH>Officer</TH><TH>Status</TH></tr></THead>
              <tbody>
                {d?.findings.top.map((f) => (
                  <TR key={f.id}>
                    <TD className="min-w-[240px] max-w-[380px] whitespace-normal"><Link className={link} href={`/intelligence/findings/${f.id}`}>{f.title}</Link><div className="text-xs text-dark-5 dark:text-dark-6">{f.findingNo} · {FINDING_CATEGORY_LABEL[f.category]} · confidence {confidence(f.confidence)}</div></TD>
                    <TD>{monthName(f.period)}</TD>
                    <TD className="whitespace-normal">{f.costCentre ?? f.department ?? f.facility ?? 'Whole company'}</TD>
                    <TD className="text-right">{formatAmount(f.exposure, f.currency)}</TD>
                    <TD><StatusBadge status={f.risk} label={RISK_LABEL[f.risk]} /></TD>
                    <TD>{f.assignedTo?.name ?? '—'}</TD>
                    <TD><StatusBadge status={statusTone(f.status)} label={STATUS_LABEL[f.status]} /></TD>
                  </TR>
                ))}
                {!d?.findings.top.length && <EmptyRow cols={7}>{q.isLoading ? 'Loading…' : 'No open findings.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        {p && (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title="Revenue and expenditure" subtitle={`Twelve months to ${monthName(d.period)}, ${ccy}, from posted journals`} />
            <CardBody className="h-[320px]"><MonthlyPair rows={p.months.map((m) => ({ period: m.period, a: m.revenue, b: m.expenditure }))} names={['Revenue', 'Expenditure']} /></CardBody>
          </Card>
        )}
        {d?.cash && (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title="Forecast liquidity" subtitle={`Closing cash for thirteen weeks from ${formatDate(d.cash.asOf)}, ${d.cash.currency}`} action={<Link className={`text-sm ${link}`} href="/cash/forecast">Known items</Link>} />
            <CardBody>
              <div className="h-[230px]"><LiquidityChart weeks={weeks} minimum={d.cash.data.minimum_cash} /></div>
              <p className="mt-3 text-sm text-dark-5 dark:text-dark-6">
                {lowest && <>Lowest expected balance <b className="text-dark dark:text-white">{formatAmount(lowest.closing_expected, d.cash.currency)}</b> in week {lowest.week}. </>}
                {d.cash.data.trend_used ? `Booked items plus what ${d.cash.data.history_weeks} weeks of bank activity suggest is still to come.` : 'Booked items only: there is too little bank activity on record to add a trend.'}
              </p>
            </CardBody>
          </Card>
        )}
        {d?.cash && (
          <Card className="col-span-12">
            <CardHeader title="Cash-flow forecast" subtitle={d.cash.data.trend_used ? 'What is booked, and what to expect with the usual trend added' : 'Receipts and payments already booked, by week'} />
            <div className="scrollbar-thin mt-4 max-h-[360px] overflow-y-auto">
              <Table>
                <THead><tr><TH>Week to</TH><TH className="text-right">Booked in</TH><TH className="text-right">Booked out</TH>{d.cash.data.trend_used && <><TH className="text-right">Expected in</TH><TH className="text-right">Expected out</TH></>}<TH className="text-right">Closing</TH></tr></THead>
                <tbody>
                  {weeks.map((w) => (
                    <TR key={w.week}><TD>{formatDate(w.end)}</TD>{[w.known_in, w.known_out, ...(d.cash!.data.trend_used ? [w.expected_in, w.expected_out] : [])].map((v, i) => <TD key={i} className="text-right">{formatAmount(v, '')}</TD>)}<TD className={`text-right font-medium ${Number(w.closing_expected) < Number(d.cash!.data.minimum_cash) ? 'text-red dark:text-red' : ''}`}>{formatAmount(w.closing_expected, '')}</TD></TR>
                  ))}
                </tbody>
              </Table>
            </div>
          </Card>
        )}
        {d?.collections && (
          <Card className="col-span-12">
            <CardHeader title="Collection performance" subtitle={`Billed and collected by month, ${ccy}`} action={<Link className={`text-sm ${link}`} href="/ar/collections">Collections</Link>} />
            <CardBody>
              <div className="h-[260px]"><MonthlyPair rows={d.collections.map((c) => ({ period: c.period, a: c.billed, b: c.collected }))} names={['Billed', 'Collected']} /></div>
              {(() => { const c = [...d.collections].reverse().find((x) => x.rate !== null); return <p className="mt-3 text-sm text-dark-5 dark:text-dark-6">{c ? <>Collected in {monthName(c.period)}: <b className="text-dark dark:text-white">{c.rate}%</b> of what was billed that month. Money often arrives for earlier months, so one month can pass 100%.</> : 'Nothing was billed in these months.'}</p>; })()}
            </CardBody>
          </Card>
        )}
        {d?.budget && (
          <Card className="col-span-12">
            <CardHeader title="Budget utilisation" subtitle={`Spent to ${formatDate(d.budget.asOf)} and forecast to ${formatDate(d.budget.data.end)}, ${d.budget.currency}`} action={<Link className={`text-sm ${link}`} href="/budgets">Budget vs actual</Link>} />
            <div className="scrollbar-thin mt-4 max-h-[460px] overflow-y-auto">
              <Table>
                <THead><tr><TH>Vote head</TH><TH>Outlook</TH><TH className="text-right">Budget</TH><TH className="text-right">Spent</TH><TH className="text-right">Ordered or requested</TH><TH>Used</TH><TH className="text-right">Forecast at period end</TH></tr></THead>
                <tbody>
                  {budget.map((r) => {
                    const u = used(r);
                    return (
                      <TR key={r.id}>
                        <TD className="min-w-[180px] whitespace-normal"><Link className={link} href={r.path}>{r.label}</Link></TD><TD><StatusBadge status={r.status} label={BUDGET_STATUS[r.status]} /></TD>
                        <TD className="text-right">{formatAmount(r.appropriation, '')}</TD><TD className="text-right">{formatAmount(r.actual, '')}</TD><TD className="text-right">{formatAmount(Math.max(0, taken(r) - Number(r.actual)).toFixed(2), '')}</TD>
                        <TD>{u === null ? '—' : <div className="flex items-center gap-2"><div className="h-2 w-24 rounded bg-gray-2 dark:bg-white/10"><div className={`h-2 rounded ${u > 100 ? 'bg-red' : 'bg-suite'}`} style={{ width: `${Math.min(100, u)}%` }} /></div><span className="text-xs">{u.toFixed(0)}%</span></div>}</TD>
                        <TD className="text-right">{r.method === 'NONE' ? '—' : <>{formatAmount(r.forecast, '')}<div className="text-xs text-dark-5 dark:text-dark-6">likely {formatAmount(r.low, '')} to {formatAmount(r.high, '')}</div></>}</TD>
                      </TR>
                    );
                  })}
                  {!budget.length && <EmptyRow cols={7}>No vote heads in the approved budget.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        )}
        {d?.receivables && (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title="Receivables ageing" subtitle={`${formatAmount(d.receivables.total, ccy)} owed to the hospital today`} />
            <CardBody>
              <AgeingBars buckets={d.receivables.buckets} currency={ccy} />
              {!!d.receivables.priority.length && <h3 className="mb-2 mt-6 text-sm font-semibold text-dark dark:text-white">Who to follow up first</h3>}
              <ul className="space-y-2 text-sm">{d.receivables.priority.map((r) => <li key={r.name} className="flex flex-wrap justify-between gap-x-4 text-dark dark:text-white"><span>{r.name}</span><span>{formatAmount(r.overdue, ccy)} late{Number(r.over90) > 0 ? <span className="text-dark-5 dark:text-dark-6">, {formatAmount(r.over90, '')} over 90 days</span> : null}</span></li>)}</ul>
              {!!d.receivables.otherCurrencies && <p className="mt-4 text-xs text-dark-5 dark:text-dark-6">{others(d.receivables.otherCurrencies)}</p>}
            </CardBody>
          </Card>
        )}
        {d?.payables && (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title="Payables ageing" subtitle={`${formatAmount(d.payables.total, ccy)} owed to suppliers today`} />
            <CardBody>
              <AgeingBars buckets={d.payables.buckets} currency={ccy} />
              {!!d.payables.largest.length && <h3 className="mb-2 mt-6 text-sm font-semibold text-dark dark:text-white">Largest unpaid invoices</h3>}
              <ul className="space-y-2 text-sm">{d.payables.largest.map((r) => <li key={r.id} className="flex flex-wrap justify-between gap-x-4 text-dark dark:text-white"><span><Link className={link} href={`/ap/invoices/${r.id}`}>{r.invoice}</Link> {r.supplier}</span><span>{formatAmount(r.open, ccy)} <span className="text-dark-5 dark:text-dark-6">due {formatDate(r.due)}</span></span></li>)}</ul>
              {!!d.payables.otherCurrencies && <p className="mt-4 text-xs text-dark-5 dark:text-dark-6">{others(d.payables.otherCurrencies)}</p>}
            </CardBody>
          </Card>
        )}
        {p && (
          <Card className="col-span-12">
            <CardHeader title="Departmental performance" subtitle={`${monthName(d.period)}, ${ccy}. Lines posted without a department are shown under their facility.`} />
            <div className="scrollbar-thin mt-4 max-h-[420px] overflow-y-auto">
              <Table>
                <THead><tr><TH>Department</TH><TH>Facility</TH><TH className="text-right">Revenue</TH><TH className="text-right">Expenditure</TH><TH className="text-right">Surplus or deficit</TH></tr></THead>
                <tbody>
                  {p.departments.map((x) => (
                    <TR key={`${x.facility}|${x.department}`}><TD>{x.department ?? 'No department'}</TD><TD>{x.facility ?? 'Whole company'}</TD><TD className="text-right">{formatAmount(x.revenue, '')}</TD><TD className="text-right">{formatAmount(x.expenditure, '')}</TD><TD className={`text-right font-medium ${Number(x.surplus) < 0 ? 'text-red dark:text-red' : ''}`}>{formatAmount(x.surplus, '')}</TD></TR>
                  ))}
                  {!p.departments.length && <EmptyRow cols={5}>Nothing was posted in this month.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        )}
      </div>
    </>
  );
}
