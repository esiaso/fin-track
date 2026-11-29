'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, DoctorRunDetail, DoctorRunRow, DoctorSummary } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const lastMonth = () => {
  const n = new Date();
  const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() - 1, 1));
  return d.toISOString().slice(0, 7);
};

export default function DoctorSettlements() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const router = useRouter();
  const enabled = !!companyId;
  const runs = useQuery({ queryKey: ['dr-runs', companyId], enabled, queryFn: () => api<DoctorRunRow[]>(`/doctors/settlement-runs?companyId=${companyId}`) });
  const summary = useQuery({ queryKey: ['dr-summary', companyId], enabled, queryFn: () => api<DoctorSummary>(`/doctors/summary?companyId=${companyId}`) });
  const [form, setForm] = useState({ periodCode: lastMonth(), payDate: new Date().toISOString().slice(0, 10) });
  const create = useMutation({
    mutationFn: () => api<DoctorRunDetail>('/doctors/settlement-runs', { method: 'POST', body: JSON.stringify({ companyId, ...form }) }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['dr-runs'] }); router.push(`/doctors/settlements/${r.id}`); },
  });
  const err = runs.error ?? create.error;

  return (
    <>
      <PageTitle title="Settlement runs" crumbs={[{ label: "Doctors' fees", href: '/doctors' }, { label: 'Settlement runs' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Runs" subtitle="Each run pays fund balances plus the period's guaranteed-minimum top-ups, net of withholding tax" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Run</TH><TH>Period</TH><TH>Pay date</TH><TH className="text-right">Doctors</TH><TH className="text-right">Gross</TH><TH className="text-right">WHT</TH><TH className="text-right">Net</TH><TH>Status</TH></tr></THead>
              <tbody>
                {(runs.data ?? []).map((r) => (
                  <TR key={r.id}>
                    <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/doctors/settlements/${r.id}`}>{r.runNo}</Link></TD>
                    <TD>{r.periodCode}</TD>
                    <TD>{formatDate(r.payDate)}</TD>
                    <TD className="text-right">{r.doctors}{r.failed ? <span className="ml-1 text-xs text-amber">({r.failed} failed)</span> : null}</TD>
                    <TD className="text-right">{formatAmount(r.gross, '')}{Number(r.topUps) ? <div className="text-xs">incl. {formatAmount(r.topUps, '')} top-ups</div> : null}</TD>
                    <TD className="text-right">{formatAmount(r.withholding, '')}</TD>
                    <TD className="text-right font-semibold">{formatAmount(r.net, '')}</TD>
                    <TD><StatusBadge status={r.status} /></TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={8}>No settlement runs yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Prepare a run" subtitle="Collections are synced first; one run can be in preparation at a time" />
          <CardBody className="space-y-3">
            <div className="flex gap-2">
              <label className="flex-1 text-xs">Guarantee period<input type="month" className="input mt-1" value={form.periodCode} onChange={(e) => setForm({ ...form, periodCode: e.target.value })} /></label>
              <label className="flex-1 text-xs">Pay date<input type="date" className="input mt-1" value={form.payDate} onChange={(e) => setForm({ ...form, payDate: e.target.value })} /></label>
            </div>
            <p className="text-sm">Eligible now: <span className="font-semibold text-dark dark:text-white">{summary.data ? formatAmount(summary.data.eligibleSettlement) : '—'}</span></p>
            <Button className="w-full" disabled={!enabled || create.isPending} onClick={() => create.mutate()}>Prepare settlement run</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
