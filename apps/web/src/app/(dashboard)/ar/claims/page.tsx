'use client';

import Link from 'next/link';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api, ClaimRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, useListParams } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { cn, formatAmount, formatDate } from '@/lib/utils';

const FILTERS = ['', 'SUBMITTED', 'QUERIED', 'RESUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'CLOSED'];

export default function ClaimsPage() {
  const { companyId } = useCompany();
  const list = useListParams();
  const status = list.get('status');
  const q = useQuery({ queryKey: ['ar-claims', companyId, status, list.query], enabled: !!companyId, queryFn: () => api<{ items: ClaimRow[]; total: number }>(`/ar/claims?companyId=${companyId}&${list.query}${status ? `&status=${status}` : ''}`), placeholderData: keepPreviousData });
  return (
    <>
      <PageTitle title="Claims" crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Claims' }]} />
      <p className="-mt-3 mb-5 max-w-3xl text-sm">Claim status is the payer&apos;s decision, mirrored from CliniTrack. Settlement is tracked separately: an approved claim stays unsettled until the remittance arrives.</p>
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <div className="flex flex-wrap gap-2 border-b border-stroke px-6 py-4 dark:border-stroke-dark">
          {FILTERS.map((x) => (
            <button key={x || 'all'} onClick={() => list.set({ status: x })} className={cn('rounded-full px-4 py-1.5 text-sm font-medium transition', status === x ? 'bg-primary text-white' : 'bg-gray-2 text-dark-4 hover:text-dark dark:bg-white/5 dark:text-dark-6')}>
              {x ? x.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : 'All'}
            </button>
          ))}
        </div>
        <Table>
          <THead><tr><TH>Claim</TH><TH>Invoice</TH><TH>Submitted</TH><TH className="text-right">Claimed (KES)</TH><TH className="text-right">Approved</TH><TH className="text-right">Rejected</TH><TH className="text-right">Received</TH><TH>Claim status</TH><TH>Settlement</TH></tr></THead>
          <tbody>
            {q.data?.items.map((c) => (
              <TR key={c.id}>
                <TD><span className="font-medium">{c.claimNumber}</span><p className="mt-0.5 max-w-[220px] truncate text-xs text-dark-5" title={c.lastNote ?? undefined}>{c.payer.name}{c.lastNote ? ` · ${c.lastNote}` : ''}</p></TD>
                <TD><Link className="text-primary" href={`/ar/invoices/${c.invoice.id}`}>{c.invoice.invoiceNumber}</Link></TD>
                <TD>{formatDate(c.submittedDate)}</TD>
                <TD className="text-right">{formatAmount(c.claimedAmount, '')}</TD>
                <TD className="text-right">{c.adjudicatedAt ? formatAmount(c.approvedAmount, '') : '—'}</TD>
                <TD className="text-right">{Number(c.rejectedAmount) ? <span className="text-red">{formatAmount(c.rejectedAmount, '')}</span> : '—'}</TD>
                <TD className="text-right">{formatAmount(c.settled, '')}</TD>
                <TD><StatusBadge status={c.status} /></TD>
                <TD><StatusBadge status={c.settlementStatus} /></TD>
              </TR>
            ))}
            {!q.isLoading && !q.data?.items.length && <EmptyRow cols={9}>No claims.</EmptyRow>}
          </tbody>
        </Table>
        <Pager {...list.pager} total={q.data?.total ?? 0} noun={['claim', 'claims']} />
      </Card>
    </>
  );
}
