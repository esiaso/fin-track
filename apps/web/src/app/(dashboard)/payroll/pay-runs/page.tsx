'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, OpenNetPayRow, PayRunDetail, PayRunRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const methodLabel = (m: string) => (m === 'MPESA' ? 'M-PESA' : 'Bank transfer');

export default function PayRunsPage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const runs = useQuery({ queryKey: ['pr-runs', companyId], enabled: !!companyId, queryFn: () => api<PayRunRow[]>(`/payroll/pay-runs?companyId=${companyId}`) });
  const open = useQuery({ queryKey: ['pr-open-net', companyId], enabled: !!companyId, queryFn: () => api<OpenNetPayRow[]>(`/payroll/open-net-pay?companyId=${companyId}`) });
  const chosen = (open.data ?? []).filter((o) => picked[o.lineId]);
  const methods = [...new Set(chosen.map((c) => c.method))];
  const create = useMutation({
    mutationFn: () => api<PayRunDetail>('/payroll/pay-runs', { method: 'POST', body: JSON.stringify({ companyId, payDate: new Date().toISOString().slice(0, 10), method: methods[0], items: chosen.map((c) => ({ lineId: c.lineId })) }) }),
    onSuccess: (r) => router.push(`/payroll/pay-runs/${r.id}`),
  });
  const err = runs.error ?? open.error ?? create.error;

  return (
    <>
      <PageTitle title="Salary pay runs" crumbs={[{ label: 'Payroll liabilities', href: '/payroll' }, { label: 'Pay runs' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <Card className="col-span-12 2xl:col-span-7">
          <CardHeader title="Pay runs" subtitle="Prepared by payroll, approved by a second person, released by treasury" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Run</TH><TH>Pay date</TH><TH>Channel</TH><TH className="text-right">Staff</TH><TH className="text-right">Total</TH><TH className="text-right">Paid</TH><TH>Status</TH></tr></THead>
              <tbody>
                {runs.data?.map((r) => (
                  <TR key={r.id}>
                    <TD><Link className="font-medium text-primary" href={`/payroll/pay-runs/${r.id}`}>{r.runNo}</Link></TD>
                    <TD>{formatDate(r.payDate)}</TD><TD>{methodLabel(r.method)}</TD><TD className="text-right">{r.itemCount}</TD>
                    <TD className="text-right">{formatAmount(r.total, r.currency)}</TD><TD className="text-right">{formatAmount(r.paid, r.currency)}</TD>
                    <TD><StatusBadge status={r.status} />{r.failed > 0 && <StatusBadge className="ml-1" status="FAILED" label={`${r.failed} failed`} />}</TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={7}>No pay runs yet. Start one from a posted payroll batch.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-5">
          <CardHeader title="Net pay still owed" subtitle="Unpaid, failed or returned salaries; pick some to re-queue" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH /><TH>Employee</TH><TH>Batch</TH><TH className="text-right">Open</TH><TH>Note</TH></tr></THead>
              <tbody>
                {open.data?.map((o) => (
                  <TR key={o.lineId}>
                    <TD><input type="checkbox" disabled={o.onRun} checked={!!picked[o.lineId]} onChange={(e) => setPicked({ ...picked, [o.lineId]: e.target.checked })} aria-label={`Select ${o.employeeRef}`} /></TD>
                    <TD><span className="font-medium">{o.employeeRef}</span><span className="ml-1 text-xs text-dark-5">{methodLabel(o.method)}</span></TD>
                    <TD><Link className="text-primary" href={`/payroll/batches/${o.batch.id}`}>{o.batch.periodCode}</Link></TD>
                    <TD className="text-right">{formatAmount(o.open, '')}</TD>
                    <TD className="max-w-[180px] whitespace-normal text-xs">{o.onRun ? 'On a pay run' : o.lastFailure ? <span className="text-amber">{o.lastFailure}</span> : '—'}</TD>
                  </TR>
                ))}
                {!open.isLoading && !open.data?.length && <EmptyRow cols={5}>Every posted salary is paid.</EmptyRow>}
              </tbody>
            </Table>
          </div>
          {chosen.length > 0 && (
            <CardBody className="border-t border-stroke dark:border-stroke-dark">
              {methods.length > 1 ? <p className="text-sm text-amber">Pick employees paid by one channel at a time.</p> : <Button className="w-full" disabled={create.isPending} onClick={() => create.mutate()}>Create {methodLabel(methods[0])} run for {chosen.length}</Button>}
            </CardBody>
          )}
        </Card>
      </div>
    </>
  );
}
