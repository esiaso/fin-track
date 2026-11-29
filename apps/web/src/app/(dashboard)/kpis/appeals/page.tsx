'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, AppealRow, KPI_ROLE_LABEL } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

export default function Appeals() {
  const { companyId } = useCompany();
  const [status, setStatus] = useState('OPEN');
  const list = useQuery({ queryKey: ['kpi-appeals', companyId, status], enabled: !!companyId, queryFn: () => api<AppealRow[]>(`/kpis/appeals?companyId=${companyId}${status ? `&status=${status}` : ''}`) });
  return (
    <>
      <PageTitle title="KPI appeals" crumbs={[{ label: 'Performance' }, { label: 'Appeals' }]} />
      {list.error ? <div className="mb-4"><ErrorNotice error={list.error} /></div> : null}
      <Card>
        <CardHeader title="Appeals" subtitle="Each appeal names one KPI line; an approver who is neither the person scored nor the appellant decides it on the scorecard, and the before and after values are kept" action={
          <select className="input h-9 w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status"><option value="OPEN">Open</option><option value="ACCEPTED">Accepted</option><option value="REJECTED">Rejected</option><option value="">All</option></select>
        } />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Person</TH><TH>KPI</TH><TH>Reason</TH><TH className="text-right">Actual</TH><TH className="text-right">Proposed</TH><TH>Status</TH><TH /></tr></THead>
            <tbody>
              {(list.data ?? []).map((a) => (
                <TR key={a.id}>
                  <TD className="font-medium">{a.subject ?? 'Team'}<div className="text-xs font-normal">{KPI_ROLE_LABEL[a.scorecard.role]} · {formatDate(a.scorecard.periodFrom)}</div></TD>
                  <TD className="max-w-[200px] whitespace-normal">{a.kpiName}</TD>
                  <TD className="max-w-[320px] whitespace-normal text-xs">{a.reason}<div className="mt-0.5 text-dark-5 dark:text-dark-6">by {a.raisedByName} · {formatDate(a.createdAt)}</div></TD>
                  <TD className="text-right">{a.beforeActual ?? '—'}{a.afterActual && a.status === 'ACCEPTED' && <div className="text-xs text-green">→ {a.afterActual}</div>}</TD>
                  <TD className="text-right">{a.proposedActual ?? '—'}</TD>
                  <TD><StatusBadge status={a.status} /></TD>
                  <TD className="text-right"><Link className="text-sm font-medium text-primary" href={`/kpis/${a.scorecardId}`}>Open scorecard</Link></TD>
                </TR>
              ))}
              {!list.isLoading && !list.data?.length && <EmptyRow cols={7}>No appeals.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
