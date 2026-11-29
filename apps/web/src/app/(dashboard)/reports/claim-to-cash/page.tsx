'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarClock, FileCheck2, HandCoins, Receipt } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Cell, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, ClaimToCash, Payer } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount } from '@/lib/utils';

const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));
const STAGE_COLORS = ['#16345B', '#0B65B9', '#5B8DEF', '#BE185D', '#22AD5C'];
const quarterStart = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth() - 2, 1)).toISOString().slice(0, 10); };

export default function ClaimToCashPage() {
  const { companyId } = useCompany();
  const enabled = !!companyId;
  const [from, setFrom] = useState(quarterStart());
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const [payerId, setPayerId] = useState('');
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const q = useQuery({ queryKey: ['claim-to-cash', companyId, from, to, payerId], enabled, queryFn: () => api<ClaimToCash>(`/reports/claim-to-cash?companyId=${companyId}&from=${from}&to=${to}${payerId ? `&payerId=${payerId}` : ''}`) });
  const f = q.data;
  const ccy = f?.currency ?? 'KES';
  const stage = (k: string) => f?.stages.find((s) => s.key === k);
  const chart = (f?.stages ?? []).map((s) => ({ name: s.label, amount: Number(s.amount), pct: s.pctOfBilled }));
  const leak = f ? [
    ['Not claimed yet', f.leakage.notClaimed], ['Rejected by payers', f.leakage.rejected], ['Credited', f.leakage.credited],
    ['Written off', f.leakage.writtenOff], ['Moved to patients', f.leakage.transferredToPatients], ['Still open', f.leakage.stillOpen],
  ] : [];
  const days = (n: number | null) => (n === null ? '—' : `${n} days`);

  return (
    <>
      <PageTitle title="Claim-to-cash" crumbs={[{ label: 'Reporting', href: '/reports' }, { label: 'Claim-to-cash' }]} action={
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" className="input w-auto" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
          <input type="date" className="input w-auto" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          <select className="input w-auto" value={payerId} onChange={(e) => setPayerId(e.target.value)} aria-label="Payer"><option value="">All payers</option>{(payers.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
          <ExportButtons section="CLAIM_TO_CASH" params={{ from, to, asOf: to }} />
        </div>
      } />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Receipt} tone="#16345B" label="Billed to SHA and insurers" value={f ? formatAmount(stage('BILLED')?.amount, ccy) : '—'} hint="invoices dated in the period" />
        <Stat icon={FileCheck2} tone="#0B65B9" label="Claimed" value={f ? `${stage('CLAIMED')?.pctOfBilled ?? '0'}%` : '—'} hint={f ? formatAmount(stage('CLAIMED')?.amount, ccy) : undefined} />
        <Stat icon={HandCoins} tone="#22AD5C" label="Collected" value={f ? `${stage('COLLECTED')?.pctOfBilled ?? '0'}%` : '—'} hint={f ? formatAmount(stage('COLLECTED')?.amount, ccy) : undefined} />
        <Stat icon={CalendarClock} tone="#BE185D" label="Invoice to first cash" value={f ? days(f.cycleDays.invoiceToFirstCash) : '—'} hint={f ? `${days(f.cycleDays.invoiceToSubmission)} to submit · ${days(f.cycleDays.submissionToAdjudication)} to adjudicate` : undefined} />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Funnel" subtitle={f?.cohort} />
          <CardBody className="h-[300px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chart} layout="vertical" margin={{ top: 0, right: 60, left: 10, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="#E6EBF1" />
                <XAxis type="number" tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
                <YAxis type="category" dataKey="name" tickLine={false} axisLine={false} fontSize={12} width={170} />
                <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2), ccy)} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                <Bar dataKey="amount" radius={[0, 4, 4, 0]} maxBarSize={34}>
                  {chart.map((_, i) => <Cell key={i} fill={STAGE_COLORS[i % STAGE_COLORS.length]} />)}
                  <LabelList dataKey="pct" position="right" formatter={(v: string | null) => (v === null ? '' : `${Number(v).toFixed(0)}%`)} fontSize={12} />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </CardBody>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Where the money went" subtitle="Of the amount billed to claimable payers" />
          <CardBody className="space-y-2.5 text-sm">
            {leak.map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3"><span>{k}</span><span className="font-medium text-dark dark:text-white">{formatAmount(v, '')}</span></div>
            ))}
            {f && (
              <div className="space-y-2.5 border-t border-stroke pt-3 dark:border-stroke-dark">
                <div className="flex justify-between gap-3"><span>Allocated to vote heads</span><span className="font-medium text-dark dark:text-white">{formatAmount(f.downstream.allocatedToVoteHeads, '')}</span></div>
                <div className="flex justify-between gap-3"><span>Doctors&apos; share earned</span><span className="font-medium text-dark dark:text-white">{formatAmount(f.downstream.doctorShareEarned, '')}</span></div>
                <div className="flex justify-between gap-3"><span>Doctors&apos; share accrued on collection</span><span className="font-medium text-dark dark:text-white">{formatAmount(f.downstream.doctorShareAccrued, '')}</span></div>
                <p className="text-xs">{f.downstream.allocatedNote}. {f.direct.note}: billed {formatAmount(f.direct.billed, '')}, collected {formatAmount(f.direct.collected, '')}.</p>
              </div>
            )}
          </CardBody>
        </Card>

        <Card className="col-span-12">
          <CardHeader title="By payer" subtitle="Rejection rate is rejected ÷ claimed; collection rate is collected ÷ billed" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Payer</TH><TH className="text-right">Invoices</TH><TH className="text-right">Billed</TH><TH className="text-right">Claimed</TH><TH className="text-right">Approved</TH><TH className="text-right">Rejected</TH><TH className="text-right">Collected</TH><TH className="text-right">Open</TH><TH className="text-right">Rejection</TH><TH className="text-right">Collected</TH><TH className="text-right">Days to cash</TH></tr></THead>
              <tbody>
                {(f?.byPayer ?? []).map((p) => (
                  <TR key={p.payerId}>
                    <TD className="font-medium">{p.name}<div className="text-xs font-normal">{p.type.replace('_', ' ').toLowerCase()}{!p.claimable && ' · direct billed'}</div></TD>
                    <TD className="text-right">{p.invoices}</TD>
                    <TD className="text-right">{formatAmount(p.billed, '')}</TD>
                    <TD className="text-right">{p.claimable ? formatAmount(p.claimed, '') : '—'}</TD>
                    <TD className="text-right">{p.claimable ? formatAmount(p.approved, '') : '—'}</TD>
                    <TD className="text-right">{p.claimable ? formatAmount(p.rejected, '') : '—'}</TD>
                    <TD className="text-right">{formatAmount(p.collected, '')}</TD>
                    <TD className="text-right">{formatAmount(p.open, '')}</TD>
                    <TD className="text-right">{p.rejectionRate === null ? '—' : `${Number(p.rejectionRate).toFixed(1)}%`}</TD>
                    <TD className="text-right">{p.collectionRate === null ? '—' : `${Number(p.collectionRate).toFixed(1)}%`}</TD>
                    <TD className="text-right">{p.daysToCash ?? '—'}</TD>
                  </TR>
                ))}
                {!q.isLoading && !f?.byPayer.length && <EmptyRow cols={11}>No payer invoices in the period.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
