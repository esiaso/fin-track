'use client';

import Link from 'next/link';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api, PayrollBatchRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const STATUSES = ['', 'VALIDATED', 'POSTED', 'PARTIALLY_SETTLED', 'SETTLED', 'SUPERSEDED', 'REVERSED'];

function Batches() {
  const { companyId } = useCompany();
  const params = useSearchParams();
  const [period, setPeriod] = useState(params.get('period') ?? '');
  const [status, setStatus] = useState('');
  const qs = new URLSearchParams({ companyId: companyId ?? '', ...(period ? { periodCode: period } : {}), ...(status ? { status } : {}) });
  const q = useQuery({ queryKey: ['pr-batches', companyId, period, status], enabled: !!companyId, queryFn: () => api<PayrollBatchRow[]>(`/payroll/batches?${qs}`) });

  const paged = usePagedRows(q.data, `${period} ${status}`);
  return (
    <>
      <PageTitle title="Payroll batches" crumbs={[{ label: 'Payroll liabilities', href: '/payroll' }, { label: 'Batches' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <CardHeader
          title="Batches from PeopleTrack"
          subtitle="Approved upstream, validated here (control totals and content hash), posted on finance approval"
          action={
            <div className="flex gap-2">
              <input className="input w-32" placeholder="YYYY-MM" value={period} onChange={(e) => setPeriod(e.target.value)} aria-label="Period" />
              <select className="input w-44" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
                {STATUSES.map((s) => <option key={s} value={s}>{s ? s.replace(/_/g, ' ').toLowerCase() : 'All statuses'}</option>)}
              </select>
            </div>
          }
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Batch</TH><TH>Period</TH><TH>Type</TH><TH>Pay date</TH><TH className="text-right">Staff</TH><TH className="text-right">Gross</TH><TH className="text-right">Net pay</TH><TH>Status</TH></tr></THead>
            <tbody>
              {paged.rows.map((b) => (
                <TR key={b.id}>
                  <TD><Link className="font-medium text-primary" href={`/payroll/batches/${b.id}`}>{b.batchRef}</Link><span className="ml-1 text-xs text-dark-5">v{b.sourceVersion}</span></TD>
                  <TD>{b.periodCode}</TD>
                  <TD><StatusBadge status={b.batchType} /></TD>
                  <TD>{formatDate(b.payDate)}</TD>
                  <TD className="text-right">{b.employeeCount}</TD>
                  <TD className="text-right">{formatAmount(b.grossTotal, b.currency)}</TD>
                  <TD className="text-right font-medium">{formatAmount(b.netTotal, b.currency)}</TD>
                  <TD><StatusBadge status={b.status} label={b.status === 'VALIDATED' ? 'Awaiting approval' : undefined} /></TD>
                </TR>
              ))}
              {!q.isLoading && !q.data?.length && <EmptyRow cols={8}>No batches match.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['batch', 'batches']} />
        </div>
      </Card>
    </>
  );
}

export default function BatchesPage() {
  return <Suspense><Batches /></Suspense>;
}
