'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Landmark, Hourglass, TrendingDown, ArrowDownToLine } from 'lucide-react';
import { api, FORECAST_CATEGORY_LABEL, Liquidity } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** Daily liquidity: cash by account and currency, what is committed to go out over 13 weeks, and how long the cash lasts. */
export default function LiquidityPage() {
  const { companyId } = useCompany();
  const q = useQuery({ queryKey: ['treasury-liquidity', companyId], enabled: !!companyId, queryFn: () => api<Liquidity>(`/treasury/liquidity?companyId=${companyId}`) });
  const l = q.data;
  const ccy = l?.currency ?? 'KES';
  return (
    <>
      <PageTitle title="Liquidity" crumbs={[{ label: 'Treasury' }, { label: 'Liquidity' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {l && (
        <>
          <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat icon={Landmark} tone="#BE185D" label="Cash (book)" value={formatAmount(l.cash, ccy)} hint={`${l.accounts.length} accounts at ${formatDate(l.asOf)}`} />
            <Stat icon={ArrowDownToLine} tone="#0B65B9" label={`Committed out, ${l.horizonWeeks} weeks`} value={formatAmount(l.committedOut, ccy)} hint={`expected in ${formatAmount(l.expectedIn, ccy)}`} />
            <Stat icon={Hourglass} tone="#22AD5C" label="Runway" value={l.runwayDays === null ? 'Not limited' : `${l.runwayDays} days`} hint="cash ÷ average daily committed outflow" />
            <Stat icon={TrendingDown} tone="#F59460" label="Lowest forecast closing" value={formatAmount(l.lowest.closing, ccy)} hint={`week ${l.lowest.week}`} />
          </div>
          <div className="grid grid-cols-12 gap-6">
            <Card className="col-span-12 xl:col-span-7">
              <CardHeader title="Cash by account" subtitle="Book balance of each bank, cash office, M-PESA and card account" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Account</TH><TH>Kind</TH><TH>Facility</TH><TH className="text-right">Balance</TH></tr></THead>
                  <tbody>
                    {l.accounts.map((a) => (
                      <TR key={a.id}><TD>{a.code}<div className="text-xs text-dark-5">{a.name}</div></TD><TD className="text-sm">{a.kind.toLowerCase()}</TD><TD>{a.facility ?? 'All'}</TD><TD className="text-right">{formatAmount(a.balance, a.currency)}</TD></TR>
                    ))}
                    {!l.accounts.length && <EmptyRow cols={4}>No bank accounts are set up.</EmptyRow>}
                    {l.byCurrency.map((c) => <TR key={c.currency}><TD className="font-medium">Total {c.currency}</TD><TD /><TD className="text-xs">{c.accounts} account{c.accounts === 1 ? '' : 's'}</TD><TD className="text-right font-semibold">{formatAmount(c.balance, c.currency)}</TD></TR>)}
                  </tbody>
                </Table>
              </div>
            </Card>
            <div className="col-span-12 space-y-6 xl:col-span-5">
              <Card>
                <CardHeader title="Committed outflows" subtitle={`Next ${l.horizonWeeks} weeks, from the cash forecast`} />
                <div className="mt-4">
                  <Table>
                    <tbody>
                      {Object.entries(l.committedByCategory).map(([k, v]) => <TR key={k}><TD>{FORECAST_CATEGORY_LABEL[k] ?? k}</TD><TD className="text-right">{formatAmount(v, ccy)}</TD></TR>)}
                      {!Object.keys(l.committedByCategory).length && <EmptyRow cols={2}>Nothing committed.</EmptyRow>}
                    </tbody>
                  </Table>
                </div>
              </Card>
              <Card>
                <CardHeader title="Runs awaiting release" subtitle="Approved; above the threshold two signatories must sign" />
                <div className="mt-4">
                  <Table>
                    <tbody>
                      {l.awaitingRelease.map((r) => (
                        <TR key={r.id}>
                          <TD><Link className="text-primary" href={r.kind === 'SUPPLIERS' ? `/ap/payment-runs/${r.id}` : `/payroll/pay-runs/${r.id}`}>{r.runNo}</Link><div className="text-xs text-dark-5">{r.kind === 'SUPPLIERS' ? 'Suppliers' : 'Salaries'} · {formatDate(r.date)}</div></TD>
                          <TD className="text-right">{formatAmount(r.amount, r.currency)}</TD>
                        </TR>
                      ))}
                      {!l.awaitingRelease.length && <EmptyRow cols={2}>None waiting.</EmptyRow>}
                    </tbody>
                  </Table>
                </div>
              </Card>
            </div>
            <Card className="col-span-12">
              <CardHeader title="13-week view" subtitle="Weekly totals from the cash forecast" action={<Link className="text-sm text-primary" href="/cash/forecast">Forecast detail</Link>} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Week</TH><TH className="text-right">In</TH><TH className="text-right">Out</TH><TH className="text-right">Closing</TH></tr></THead>
                  <tbody>
                    {l.weeks.map((w) => (
                      <TR key={w.week}><TD>W{w.week} <span className="text-xs text-dark-5">{formatDate(w.from)} to {formatDate(w.to)}</span></TD><TD className="text-right">{formatAmount(w.totalIn, ccy)}</TD><TD className="text-right">{formatAmount(w.totalOut, ccy)}</TD><TD className={`text-right ${Number(w.closing) < 0 ? 'text-red' : ''}`}>{formatAmount(w.closing, ccy)}</TD></TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
