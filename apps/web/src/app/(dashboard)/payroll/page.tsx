'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlarmClock, Banknote, ClipboardCheck, Landmark } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, PayrollPeriodRow, PayrollScheduleRow, PayrollSummary, ReconRow, STATUTORY_BUCKETS, StatutoryAgeingRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

const BUCKET_COLORS = ['#22AD5C', '#F59E0B', '#F2994A', '#F23030', '#9B1C1C'];
const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));

export default function PayrollOverview() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [asOf, setAsOf] = useState(() => new Date().toISOString().slice(0, 10));
  const enabled = !!companyId;
  const summary = useQuery({ queryKey: ['pr-summary', companyId, asOf], enabled, queryFn: () => api<PayrollSummary>(`/payroll/summary?companyId=${companyId}&asOf=${asOf}`) });
  const schedule = useQuery({ queryKey: ['pr-schedule', companyId, asOf], enabled, queryFn: () => api<PayrollScheduleRow[]>(`/payroll/liability-schedule?companyId=${companyId}&asOf=${asOf}`) });
  const ageing = useQuery({ queryKey: ['pr-ageing', companyId, asOf], enabled, queryFn: () => api<StatutoryAgeingRow[]>(`/payroll/statutory-ageing?companyId=${companyId}&asOf=${asOf}`) });
  const recon = useQuery({ queryKey: ['pr-recon', companyId], enabled, queryFn: () => api<ReconRow[]>(`/payroll/reconciliation?companyId=${companyId}`) });
  const periods = useQuery({ queryKey: ['pr-periods', companyId], enabled, queryFn: () => api<PayrollPeriodRow[]>(`/payroll/periods?companyId=${companyId}`) });
  const lock = useMutation({ mutationFn: (periodCode: string) => api('/payroll/periods/lock', { method: 'POST', body: JSON.stringify({ companyId, periodCode }) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['pr-periods'] }) });
  const s = summary.data;
  const reconciled = recon.data?.every((r) => Number(r.difference) === 0);
  const chart = (ageing.data ?? []).map((a) => ({ code: a.code, ...Object.fromEntries(STATUTORY_BUCKETS.map(([k]) => [k, Number(a[k])])) }));
  const err = summary.error ?? schedule.error ?? ageing.error ?? recon.error ?? periods.error ?? lock.error;

  return (
    <>
      <PageTitle title="Payroll liabilities" crumbs={[{ label: 'Payroll liabilities' }]} action={<div className="flex flex-wrap items-center gap-2"><input type="date" className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As of" /><ExportButtons section="PAYROLL_LIABILITIES" params={{ asOf }} /></div>} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Banknote} tone="#BE185D" label="Net pay owed" value={s ? formatAmount(s.openNetPay) : '—'} hint={s ? `${s.employeesOwed} employees · ${s.failedPayments} failed payments` : undefined} />
        <Stat icon={Landmark} tone="#0B65B9" label="Statutory payable" value={s ? formatAmount(s.openStatutory) : '—'} hint="PAYE, NSSF, SHIF, housing levy" />
        <Stat icon={AlarmClock} tone="#F23030" label="Statutory overdue" value={s ? formatAmount(s.overdueStatutory) : '—'} hint={`past due date as of ${asOf}`} />
        <Stat icon={ClipboardCheck} tone="#F59E0B" label="Awaiting approval" value={s ? String(s.batchesAwaitingApproval) : '—'} hint={s ? `${s.activePayRuns} pay runs in progress` : undefined} />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Liability schedule" subtitle="What payroll owes each statutory body and third party" action={<Link className="text-sm font-medium text-primary" href="/payroll/remittances">Remit</Link>} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Creditor</TH><TH className="text-right">Accrued</TH><TH className="text-right">Remitted</TH><TH className="text-right">Open</TH><TH className="text-right">Overdue</TH><TH>Next due</TH></tr></THead>
              <tbody>
                {(schedule.data ?? []).map((r) => (
                  <TR key={r.creditorId}>
                    <TD><span className="font-medium text-dark dark:text-white">{r.name}</span><StatusBadge className="ml-2" status={r.kind} label={r.kind === 'STATUTORY' ? 'Statutory' : 'Third party'} /></TD>
                    <TD className="text-right">{formatAmount(r.accrued, '')}</TD>
                    <TD className="text-right">{formatAmount(r.remitted, '')}</TD>
                    <TD className="text-right font-semibold">{formatAmount(r.open, '')}</TD>
                    <TD className={`text-right ${Number(r.overdue) > 0 ? 'font-semibold text-red' : ''}`}>{Number(r.overdue) ? formatAmount(r.overdue, '') : '—'}</TD>
                    <TD>{r.nextDue ? formatDate(r.nextDue) : '—'}</TD>
                  </TR>
                ))}
                {!schedule.isLoading && !schedule.data?.length && <EmptyRow cols={6}>No payroll creditors configured.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="col-span-12 space-y-4 2xl:col-span-4 2xl:space-y-7">
          <Card>
            <CardHeader title="Control reconciliation" subtitle="Payroll accounts in the GL vs the payroll sub-ledger" action={recon.data ? <StatusBadge status={reconciled ? 'SETTLED' : 'EXCEPTION'} label={reconciled ? 'Reconciled' : 'Difference'} /> : null} />
            <CardBody className="space-y-2 text-sm">
              {(recon.data ?? []).map((r) => (
                <div key={r.accountId} className="flex justify-between gap-3">
                  <span className="truncate"><span className="font-medium text-dark dark:text-white">{r.code}</span> {r.name}</span>
                  <span className={Number(r.difference) ? 'font-semibold text-red' : 'text-dark dark:text-white'}>{formatAmount(r.glBalance, '')}</span>
                </div>
              ))}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Payroll periods" subtitle="Lock a period once every batch is posted" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Period</TH><TH className="text-right">Net</TH><TH>Status</TH><TH /></tr></THead>
                <tbody>
                  {(periods.data ?? []).slice(0, 6).map((p) => (
                    <TR key={p.id}>
                      <TD className="font-medium"><Link className="hover:text-primary" href={`/payroll/batches?period=${p.periodCode}`}>{p.periodCode}</Link></TD>
                      <TD className="text-right">{formatAmount(p.net, '')}</TD>
                      <TD><StatusBadge status={p.status} />{p.awaitingApproval > 0 && <StatusBadge className="ml-1" status="VALIDATED" label={`${p.awaitingApproval} to approve`} />}</TD>
                      <TD className="text-right">{p.status === 'OPEN' && <Button size="sm" variant="ghost" disabled={p.awaitingApproval > 0 || lock.isPending} onClick={() => lock.mutate(p.periodCode)}>Lock</Button>}</TD>
                    </TR>
                  ))}
                  {!periods.isLoading && !periods.data?.length && <EmptyRow cols={4}>No payroll received yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Statutory remittance ageing" subtitle="Open amounts by days past the due date" />
        <CardBody className="h-[300px]">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
              <XAxis dataKey="code" tickLine={false} axisLine={false} fontSize={12} />
              <YAxis tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
              <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2))} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
              <Legend iconType="circle" wrapperStyle={{ fontSize: 12 }} />
              {STATUTORY_BUCKETS.map(([k, label], i) => <Bar key={k} dataKey={k} name={label} stackId="a" fill={BUCKET_COLORS[i]} maxBarSize={52} />)}
            </BarChart>
          </ResponsiveContainer>
        </CardBody>
      </Card>
    </>
  );
}
