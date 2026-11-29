'use client';

import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banknote, HandCoins, RefreshCw, ShieldAlert, Wallet } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, DoctorPositions, DoctorRecon, DoctorSummary, modelLabel } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount } from '@/lib/utils';

const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));

export default function DoctorsOverview() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const summary = useQuery({ queryKey: ['dr-summary', companyId], enabled, queryFn: () => api<DoctorSummary>(`/doctors/summary?companyId=${companyId}`) });
  const pos = useQuery({ queryKey: ['dr-positions', companyId], enabled, queryFn: () => api<DoctorPositions>(`/doctors/positions?companyId=${companyId}`) });
  const recon = useQuery({ queryKey: ['dr-recon', companyId], enabled, queryFn: () => api<DoctorRecon[]>(`/doctors/reconciliation?companyId=${companyId}`) });
  const sync = useMutation({
    mutationFn: () => api('/doctors/sync', { method: 'POST', body: JSON.stringify({ companyId }) }),
    onSuccess: () => ['dr-summary', 'dr-positions', 'dr-recon'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })),
  });
  const s = summary.data;
  const reconciled = recon.data?.every((r) => Number(r.difference) === 0);
  const chart = (s?.byModel ?? []).map((m) => ({ model: modelLabel(m.model === 'NO_CONTRACT' ? null : m.model), Earned: Number(m.earned), Payable: Number(m.payable), Exposure: Number(m.exposure) }));
  const err = summary.error ?? pos.error ?? recon.error ?? sync.error;

  return (
    <>
      <PageTitle
        title="Doctors' fees"
        crumbs={[{ label: "Doctors' fees" }]}
        action={<div className="flex flex-wrap items-center gap-2"><ExportButtons section="DOCTOR_FUND" /><Button variant="outline" disabled={sync.isPending || !enabled} onClick={() => sync.mutate()}><RefreshCw size={16} className="mr-2" />{sync.isPending ? 'Syncing…' : 'Sync collections'}</Button></div>}
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Wallet} tone="#BE185D" label="Payable to doctors" value={s ? formatAmount(s.payable) : '—'} hint={s ? `share of matched collections · earned ${formatAmount(s.earned, '')} (memo)` : undefined} />
        <Stat icon={HandCoins} tone="#22AD5C" label="Eligible to pay now" value={s ? formatAmount(s.eligibleSettlement) : '—'} hint={s ? `+ ${formatAmount(s.eligibleAdvance, '')} advance headroom` : undefined} />
        <Stat icon={Banknote} tone="#0B65B9" label="Cash disbursed" value={s ? formatAmount(s.disbursedNet) : '—'} hint={s ? `${formatAmount(s.withholding, '')} tax withheld` : undefined} />
        <Stat icon={ShieldAlert} tone="#F23030" label="Hospital exposure" value={s ? formatAmount(s.exposure) : '—'} hint={s ? `advances ${formatAmount(s.exposureAdvances, '')} · guarantees ${formatAmount(s.exposureGuarantee, '')}` : undefined} />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-8">
          <CardHeader title="By fee model" subtitle="Earned (memo) vs payable vs unrecovered exposure" />
          <CardBody className="h-[300px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                <XAxis dataKey="model" tickLine={false} axisLine={false} fontSize={11} interval={0} />
                <YAxis tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
                <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2))} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                <Legend iconType="circle" wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="Earned" fill="#C7C4F9" maxBarSize={36} radius={[4, 4, 0, 0]} />
                <Bar dataKey="Payable" fill="#BE185D" maxBarSize={36} radius={[4, 4, 0, 0]} />
                <Bar dataKey="Exposure" fill="#F23030" maxBarSize={36} radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </CardBody>
        </Card>
        <div className="col-span-12 space-y-4 xl:col-span-4 2xl:space-y-7">
          <Card>
            <CardHeader title="Control reconciliation" subtitle="GL vs doctor sub-ledger" action={recon.data ? <StatusBadge status={reconciled ? 'SETTLED' : 'EXCEPTION'} label={reconciled ? 'Reconciled' : 'Difference'} /> : null} />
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
            <CardHeader title="Needs attention" />
            <CardBody className="space-y-2.5 text-sm">
              <Row label="Fee lines without a contract" value={s?.uncontractedLines} href="/doctors/register" />
              <Row label="Contracts awaiting approval" value={s?.draftContracts} href="/doctors/register" />
              <Row label="Advances awaiting approval / payment" value={s?.pendingAdvances} href="/doctors/advances" />
              <Row label="Settlement runs in progress" value={s?.activeRuns} href="/doctors/settlements" />
              <Row label="Doctors overpaid (negative fund)" value={s?.overpaidDoctors} href="/doctors/advances" />
              <p className="pt-1 text-xs">Last sync: {s?.lastSyncAt ? new Date(s.lastSyncAt).toLocaleString() : 'never'} · runs hourly</p>
            </CardBody>
          </Card>
        </div>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Doctor positions" subtitle="Earned is what the doctor would get if everything billed were collected; only collections become payable" />
        <div className="mt-4">
          <Table>
            <THead>
              <tr><TH>Doctor</TH><TH>Model</TH><TH className="text-right">Earned</TH><TH className="text-right">Collected</TH><TH className="text-right">Payable</TH><TH className="text-right">Advance headroom</TH><TH className="text-right">Disbursed</TH><TH className="text-right">Exposure</TH></tr>
            </THead>
            <tbody>
              {(pos.data?.doctors ?? []).map((d) => (
                <TR key={d.doctorId}>
                  <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/doctors/${d.doctorId}`}>{d.name}</Link><div className="text-xs">{d.code}{d.specialty ? ` · ${d.specialty}` : ''}</div></TD>
                  <TD>{d.model ? <StatusBadge status="PENDING" label={modelLabel(d.model)} /> : <StatusBadge status="UNCONTRACTED" label="No contract" />}</TD>
                  <TD className="text-right">{formatAmount(d.earned, '')}</TD>
                  <TD className="text-right">{formatAmount(d.collected, '')}</TD>
                  <TD className={`text-right font-semibold ${d.overpaid ? 'text-red' : ''}`}>{formatAmount(d.payable, '')}</TD>
                  <TD className="text-right">{Number(d.eligibleAdvance) ? formatAmount(d.eligibleAdvance, '') : '—'}</TD>
                  <TD className="text-right">{formatAmount(d.disbursedNet, '')}</TD>
                  <TD className={`text-right ${Number(d.exposure) > 0 ? 'font-semibold text-amber' : ''}`}>{Number(d.exposure) ? formatAmount(d.exposure, '') : '—'}</TD>
                </TR>
              ))}
              {!pos.isLoading && !pos.data?.doctors.length && <EmptyRow cols={8}>No doctors registered yet.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}

function Row({ label, value, href }: { label: string; value: number | undefined; href: string }) {
  return (
    <Link href={href} className="flex items-center justify-between gap-3 hover:text-primary">
      <span>{label}</span>
      <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${value ? 'bg-amber-soft text-amber' : 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6'}`}>{value ?? '—'}</span>
    </Link>
  );
}
