'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlarmClock, Banknote, Scale, Wallet } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, AR_BUCKETS, ArAgeingRow, ArSummary, debtorLabel, ReconRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount } from '@/lib/utils';

const BUCKET_COLORS = ['#22AD5C', '#BE185D', '#0B65B9', '#F59E0B', '#F2994A', '#F23030'];
const TYPE_LABEL: Record<string, string> = { SHA: 'SHA', PRIVATE_INSURER: 'Private insurers', CORPORATE: 'Corporate', GOVERNMENT: 'Government', DONOR: 'Donor', STAFF: 'Staff scheme', PATIENT: 'Patients' };
const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));

export default function ReceivablesOverview() {
  const { companyId } = useCompany();
  const [asOf, setAsOf] = useState(() => new Date().toISOString().slice(0, 10));
  const enabled = !!companyId;
  const summary = useQuery({ queryKey: ['ar-summary', companyId, asOf], enabled, queryFn: () => api<ArSummary>(`/ar/summary?companyId=${companyId}&asOf=${asOf}`) });
  const ageing = useQuery({ queryKey: ['ar-ageing', companyId, asOf], enabled, queryFn: () => api<ArAgeingRow[]>(`/ar/ageing?companyId=${companyId}&asOf=${asOf}`) });
  const recon = useQuery({ queryKey: ['ar-recon', companyId], enabled, queryFn: () => api<ReconRow[]>(`/ar/reconciliation?companyId=${companyId}`) });
  const s = summary.data;
  const cur = s?.currency ?? 'KES';
  const foreign = (s?.otherCurrencies ?? []).map((o) => formatAmount(o.open, o.currency)).join(' · ');
  const buckets = (s?.buckets ?? []).map((b, i) => ({ label: AR_BUCKETS.find(([k]) => k === b.bucket)?.[1] ?? b.bucket, value: Number(b.amount), color: BUCKET_COLORS[i] }));
  const types = (s?.byDebtorType ?? []).map((t) => ({ label: TYPE_LABEL[t.type] ?? t.type, value: Number(t.amount) }));
  const reconciled = recon.data?.every((r) => Number(r.difference) === 0);
  const err = summary.error ?? ageing.error ?? recon.error;

  return (
    <>
      <PageTitle title="Receivables overview" crumbs={[{ label: 'Receivables & claims' }]} action={<div className="flex flex-wrap items-center gap-2"><input type="date" className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As of" /><ExportButtons section="AR_AGEING" params={{ asOf }} /></div>} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Wallet} tone="#BE185D" label="Open receivables" value={s ? formatAmount(s.totalOpen, cur) : '—'} hint={foreign ? `${cur} only; also ${foreign}` : 'payers + patients'} />
        <Stat icon={AlarmClock} tone="#F59E0B" label="Overdue" value={s ? formatAmount(s.overdue, cur) : '—'} hint={`as of ${asOf}`} />
        <Stat icon={Scale} tone="#F23030" label="In dispute" value={s ? formatAmount(s.disputed, cur) : '—'} hint="excluded from dunning" />
        <Stat icon={Banknote} tone="#22AD5C" label="Unapplied cash" value={s ? formatAmount(s.unapplied, cur) : '—'} hint="awaiting allocation" />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-7">
          <CardHeader title="Ageing by days past due" subtitle="Open payer and patient balances" />
          <CardBody className="h-[300px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={buckets} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} />
                <YAxis tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
                <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2), cur)} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                <Bar dataKey="value" radius={[6, 6, 0, 0]} maxBarSize={52}>{buckets.map((b) => <Cell key={b.label} fill={b.color} />)}</Bar>
              </BarChart>
            </ResponsiveContainer>
          </CardBody>
        </Card>
        <Card className="col-span-12 xl:col-span-5">
          <CardHeader title="Open balance by debtor type" />
          <CardBody className="space-y-4">
            {types.map((t) => {
              const max = Math.max(...types.map((x) => x.value), 1);
              return (
                <div key={t.label}>
                  <div className="mb-1.5 flex justify-between text-sm"><span className="font-medium text-dark dark:text-white">{t.label}</span><span>{formatAmount(t.value.toFixed(2), cur)}</span></div>
                  <div className="h-2 rounded-full bg-gray-2 dark:bg-white/5"><div className="h-2 rounded-full bg-primary" style={{ width: `${(t.value / max) * 100}%` }} /></div>
                </div>
              );
            })}
            {!types.length && <p className="text-sm">No open receivables.</p>}
          </CardBody>
        </Card>
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Debtor ageing" subtitle="Patients appear by pseudonymous CliniTrack reference" action={<Link className="text-sm font-medium text-primary" href="/ar/collections">Collections worklist</Link>} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Debtor</TH>{AR_BUCKETS.map(([k, l]) => <TH key={k} className="text-right">{l}</TH>)}<TH className="text-right">Total</TH></tr></THead>
              <tbody>
                {(ageing.data ?? []).slice(0, 15).map((r) => (
                  <TR key={r.key}>
                    <TD>
                      {r.payer ? <Link className="font-medium hover:text-primary" href={`/ar/invoices?payerId=${r.payer.id}`}>{debtorLabel(r)}</Link> : <span className="font-medium">{debtorLabel(r)}</span>}
                      {Number(r.disputed) > 0 && <StatusBadge status="DISPUTED" className="ml-2" label="Dispute" />}
                    </TD>
                    {AR_BUCKETS.map(([k]) => <TD key={k} className="text-right">{Number(r[k]) ? formatAmount(r[k], r.currency) : '—'}</TD>)}
                    <TD className="text-right font-semibold">{formatAmount(r.total, r.currency)}</TD>
                  </TR>
                ))}
                {!ageing.isLoading && !ageing.data?.length && <EmptyRow cols={8}>No open receivables.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="col-span-12 space-y-4 2xl:col-span-4 2xl:space-y-7">
          <Card>
            <CardHeader title="Claims pipeline" action={<Link className="text-sm font-medium text-primary" href="/ar/claims">All claims</Link>} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Status</TH><TH className="text-right">Claims</TH><TH className="text-right">Claimed</TH></tr></THead>
                <tbody>
                  {(s?.claims ?? []).map((c) => <TR key={c.status}><TD><StatusBadge status={c.status} /></TD><TD className="text-right">{c.count}</TD><TD className="text-right">{formatAmount(c.claimed, cur)}</TD></TR>)}
                  {!s?.claims.length && <EmptyRow cols={3}>No claims yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Control reconciliation" subtitle="GL control accounts vs sub-ledger" action={recon.data ? <StatusBadge status={reconciled ? 'SETTLED' : 'EXCEPTION'} label={reconciled ? 'Reconciled' : 'Difference'} /> : null} />
            <CardBody className="space-y-2 text-sm">
              {(recon.data ?? []).map((r) => (
                <div key={`${r.accountId}|${r.currency}`} className="flex justify-between gap-3">
                  <span className="truncate"><span className="font-medium text-dark dark:text-white">{r.code}</span> {r.name}{r.currency !== cur ? <span className="ml-1 text-xs">({r.currency})</span> : null}</span>
                  <span className={Number(r.difference) ? 'font-semibold text-red' : 'text-dark dark:text-white'}>{formatAmount(r.glBalance, r.currency)}</span>
                </div>
              ))}
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
