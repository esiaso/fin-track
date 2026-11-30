'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight, Landmark, TrendingDown } from 'lucide-react';
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, CashForecast, FORECAST_CATEGORY_LABEL, ForecastItem } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));
const short = (v: string) => { const n = Number(v); return n === 0 ? '–' : kfmt(Math.round(n)); };
const sum = (o: Record<string, string>) => Object.values(o).reduce((a, v) => a + Number(v), 0);

export default function Forecast() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [asOf, setAsOf] = useState(new Date().toISOString().slice(0, 10));
  const fc = useQuery({ queryKey: ['cash-forecast', companyId, asOf], enabled, queryFn: () => api<CashForecast>(`/cash/forecast?companyId=${companyId}&asOf=${asOf}`) });
  const items = useQuery({ queryKey: ['cash-forecast-items', companyId], enabled, queryFn: () => api<ForecastItem[]>(`/cash/forecast/items?companyId=${companyId}`) });
  const [f, setF] = useState({ expectedOn: '', direction: 'IN' as 'IN' | 'OUT', amount: '', description: '' });
  const refresh = () => ['cash-forecast', 'cash-forecast-items'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const add = useMutation({ mutationFn: () => api('/cash/forecast/items', { method: 'POST', body: JSON.stringify({ companyId, ...f }) }), onSuccess: () => { setF({ expectedOn: '', direction: 'IN', amount: '', description: '' }); refresh(); } });
  const remove = useMutation({ mutationFn: (id: string) => api(`/cash/forecast/items/${id}/remove`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const d = fc.data;
  const ccy = d?.currency ?? 'KES';
  const chart = (d?.weeks ?? []).map((w) => ({ week: `W${w.week}`, label: `${formatDate(w.from)} – ${formatDate(w.to)}`, Receipts: Number(w.totalIn), Payments: -Number(w.totalOut), 'Closing cash': Number(w.closing) }));
  const cats = (k: 'inflows' | 'outflows') => [...new Set((d?.weeks ?? []).flatMap((w) => Object.keys(w[k])))].sort();
  const totalIn = (d?.weeks ?? []).reduce((a, w) => a + Number(w.totalIn), 0);
  const totalOut = (d?.weeks ?? []).reduce((a, w) => a + Number(w.totalOut), 0);
  const err = fc.error ?? items.error ?? add.error ?? remove.error;

  const catRow = (k: 'inflows' | 'outflows', c: string) => (
    <TR key={k + c}>
      <TD className="sticky left-0 bg-white pl-8 text-xs dark:bg-surface-dark">{FORECAST_CATEGORY_LABEL[c] ?? c}</TD>
      {d!.weeks.map((w) => <TD key={w.week} className={`text-right text-xs ${k === 'outflows' && w[k][c] ? 'text-red' : ''}`}>{w[k][c] ? (k === 'outflows' ? '-' : '') + short(w[k][c]) : '–'}</TD>)}
      <TD className="text-right text-xs">{d!.beyondHorizon[k][c] ? short(d!.beyondHorizon[k][c]) : '–'}</TD>
    </TR>
  );

  return (
    <>
      <PageTitle title="Cash forecast" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Forecast' }]} action={
        <div className="flex flex-wrap items-center gap-2"><input type="date" className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As of" /><ExportButtons section="CASH_FORECAST" params={{ asOf }} /></div>
      } />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Landmark} tone="#BE185D" label="Cash today (book)" value={d ? formatAmount(d.opening, ccy) : '—'} hint={d ? `${d.bankAccounts} bank accounts per the GL` : undefined} />
        <Stat icon={ArrowDownLeft} tone="#22AD5C" label="Expected receipts, 13 weeks" value={d ? formatAmount(totalIn.toFixed(2), ccy) : '—'} hint="timed by each payer's payment history" />
        <Stat icon={ArrowUpRight} tone="#0B65B9" label="Expected payments, 13 weeks" value={d ? formatAmount(totalOut.toFixed(2), ccy) : '—'} hint="suppliers, payroll, statutory, doctors, refunds" />
        <Stat icon={TrendingDown} tone={d && Number(d.lowest.closing) < 0 ? '#F23030' : '#22AD5C'} label="Lowest closing balance" value={d ? formatAmount(d.lowest.closing, ccy) : '—'} hint={d ? (d.lowest.week ? `in week ${d.lowest.week} (${formatDate(d.weeks[d.lowest.week - 1]?.from)})` : 'today') : undefined} />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Thirteen-week view" subtitle="Weekly receipts and payments with the running closing balance; items already late fall in week 1" />
          <CardBody className="h-[320px]">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }} stackOffset="sign">
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                <XAxis dataKey="week" tickLine={false} axisLine={false} fontSize={12} />
                <YAxis tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
                <ReferenceLine y={0} stroke="#9CA3AF" />
                <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2), '')} labelFormatter={(_, p) => p?.[0]?.payload?.label ?? ''} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                <Legend iconType="circle" wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="Receipts" stackId="a" fill="#22AD5C" radius={[4, 4, 0, 0]} maxBarSize={30} />
                <Bar dataKey="Payments" stackId="a" fill="#0B65B9" radius={[0, 0, 4, 4]} maxBarSize={30} />
                <Line dataKey="Closing cash" type="monotone" stroke="#BE185D" strokeWidth={2.5} dot={{ r: 3 }} />
              </ComposedChart>
            </ResponsiveContainer>
          </CardBody>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Assumptions" subtitle={d ? `Measured over the last ${d.assumptions.lookbackDays} days` : undefined} />
          <CardBody className="space-y-2 text-sm">
            {d && (
              <>
                <p>Patient balances are expected at the patient collection rate of <b className="text-dark dark:text-white">{(Number(d.assumptions.patientCollectionRate) * 100).toFixed(1)}%</b>.</p>
                <p>Claims not yet adjudicated are reduced by each payer&apos;s rejection rate ({formatAmount(d.excluded.rejectionHaircut, ccy)} in total).</p>
                <p>Left out: disputed receivables {formatAmount(d.excluded.disputedReceivables, ccy)} and payables on hold {formatAmount(d.excluded.payablesOnHold, ccy)}.</p>
                <p>Already late and counted in week 1: receipts {formatAmount(d.overdueIncludedInWeek1.inflows, ccy)}, payments {formatAmount(d.overdueIncludedInWeek1.outflows, ccy)}.</p>
                {!!d.assumptions.projectedPayroll.length && <p className="rounded-lg bg-amber-soft p-2.5 text-amber">Payroll for {d.assumptions.projectedPayroll.map((p) => p.period).join(', ')} is an estimate from the last regular batch until PeopleTrack sends it.</p>}
                <p>Beyond week 13: receipts {formatAmount(d.beyondHorizon.totalIn, ccy)}, payments {formatAmount(d.beyondHorizon.totalOut, ccy)}.</p>
              </>
            )}
          </CardBody>
        </Card>

        <Card className="col-span-12">
          <CardHeader title="By category and week" subtitle={`${ccy}, shortened (k = thousand, m = million); the PDF and Excel exports carry full amounts`} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH className="sticky left-0 bg-gray-1 dark:bg-surface-dark">Week starting</TH>{(d?.weeks ?? []).map((w) => <TH key={w.week} className="text-right">{w.from.slice(8)}/{w.from.slice(5, 7)}</TH>)}<TH className="text-right">Later</TH></tr></THead>
              {d && (
                <tbody>
                  <TR><TD className="sticky left-0 bg-white font-medium dark:bg-surface-dark">Opening</TD>{d.weeks.map((w) => <TD key={w.week} className="text-right text-xs">{short(w.opening)}</TD>)}<TD /></TR>
                  <TR><TD className="sticky left-0 bg-white font-medium text-green dark:bg-surface-dark">Receipts</TD>{d.weeks.map((w) => <TD key={w.week} className="text-right text-xs font-medium text-green">{short(w.totalIn)}</TD>)}<TD className="text-right text-xs">{short(String(sum(d.beyondHorizon.inflows)))}</TD></TR>
                  {cats('inflows').map((c) => catRow('inflows', c))}
                  <TR><TD className="sticky left-0 bg-white font-medium text-blue dark:bg-surface-dark">Payments</TD>{d.weeks.map((w) => <TD key={w.week} className="text-right text-xs font-medium text-blue">{Number(w.totalOut) ? '-' + short(w.totalOut) : '–'}</TD>)}<TD className="text-right text-xs">{short(String(sum(d.beyondHorizon.outflows)))}</TD></TR>
                  {cats('outflows').map((c) => catRow('outflows', c))}
                  <TR><TD className="sticky left-0 bg-white font-semibold dark:bg-surface-dark">Closing</TD>{d.weeks.map((w) => <TD key={w.week} className={`text-right text-xs font-semibold ${Number(w.closing) < 0 ? 'text-red' : ''}`}>{short(w.closing)}</TD>)}<TD /></TR>
                </tbody>
              )}
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Other expected cash flows" subtitle="Grants, loan repayments, capital purchases and anything else no sub-ledger holds" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Expected</TH><TH>Description</TH><TH className="text-right">Amount</TH><TH /></tr></THead>
              <tbody>
                {(items.data ?? []).filter((i) => i.active).map((i) => (
                  <TR key={i.id}>
                    <TD>{formatDate(i.expectedOn)}</TD>
                    <TD className="max-w-[360px] whitespace-normal">{i.description}</TD>
                    <TD className={`text-right ${i.direction === 'OUT' ? 'text-red' : 'text-green'}`}>{i.direction === 'OUT' ? '-' : '+'}{formatAmount(i.amount, '')}</TD>
                    <TD className="text-right"><Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(i.id)}>Remove</Button></TD>
                  </TR>
                ))}
                {!items.isLoading && !items.data?.filter((i) => i.active).length && <EmptyRow cols={4}>None added.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Add a cash flow" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">Expected on</label><input type="date" className="input" value={f.expectedOn} onChange={(e) => setF({ ...f, expectedOn: e.target.value })} /></div>
            <div><label className="label">Direction</label><select className="input" value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value as 'IN' | 'OUT' })}><option value="IN">Receipt</option><option value="OUT">Payment</option></select></div>
            <div><label className="label">Amount ({ccy})</label><input className="input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></div>
            <div><label className="label">Description</label><input className="input" placeholder="County capitation grant, Q4" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></div>
            <Button className="md:col-span-2 2xl:col-span-1" disabled={add.isPending || !f.expectedOn || !f.amount || f.description.length < 3} onClick={() => add.mutate()}>Add</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
