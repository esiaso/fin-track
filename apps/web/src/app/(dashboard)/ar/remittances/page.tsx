'use client';

import Link from 'next/link';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Plus, Upload } from 'lucide-react';
import { api, debtorLabel, RemittanceRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, useListParams } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { cn, formatAmount, formatDate } from '@/lib/utils';

const FILTERS = [
  { label: 'All', q: '' },
  { label: 'Payer remittances', q: '&party=PAYER' },
  { label: 'Patient receipts', q: '&party=PATIENT' },
  { label: 'Unallocated', q: '&status=UNALLOCATED' },
  { label: 'Partially allocated', q: '&status=PARTIALLY_ALLOCATED' },
];

export default function RemittancesPage() {
  const { companyId } = useCompany();
  const list = useListParams();
  const f = FILTERS.find((x) => x.label === list.get('show')) ?? FILTERS[0];
  const q = useQuery({ queryKey: ['ar-remittances', companyId, f.q, list.query], enabled: !!companyId, queryFn: () => api<{ items: RemittanceRow[]; total: number }>(`/ar/remittances?companyId=${companyId}${f.q}&${list.query}`), placeholderData: keepPreviousData });
  return (
    <>
      <PageTitle title="Remittances & receipts" crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Remittances' }]}
        action={<div className="flex flex-wrap gap-2"><Link href="/ar/uploads" className="inline-flex h-10 items-center gap-2 rounded-lg border border-primary px-5 text-sm font-medium text-primary hover:bg-primary/5"><Upload size={16} />Upload payer file</Link><Link href="/ar/remittances/new" className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary px-5 text-sm font-medium text-white hover:bg-primary/90"><Plus size={16} />Record remittance</Link></div>} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <div className="flex flex-wrap gap-2 border-b border-stroke px-6 py-4 dark:border-stroke-dark">
          {FILTERS.map((x) => (
            <button key={x.label} onClick={() => list.set({ show: x.q ? x.label : '' })} className={cn('rounded-full px-4 py-1.5 text-sm font-medium transition', f.label === x.label ? 'bg-primary text-white' : 'bg-gray-2 text-dark-4 hover:text-dark dark:bg-white/5 dark:text-dark-6')}>{x.label}</button>
          ))}
        </div>
        <Table>
          <THead><tr><TH>Reference</TH><TH>From</TH><TH>Received</TH><TH>Method</TH><TH className="text-right">Amount</TH><TH className="text-right">Allocated</TH><TH className="text-right">Unapplied</TH><TH>Status</TH></tr></THead>
          <tbody>
            {q.data?.items.map((r) => (
              <TR key={r.id}>
                <TD><Link className="font-medium text-primary" href={`/ar/remittances/${r.id}`}>{r.reference}</Link>{r.sourceSystem && <span className="ml-2 text-xs text-dark-5">CliniTrack</span>}</TD>
                <TD>{debtorLabel(r)}</TD>
                <TD>{formatDate(r.receivedDate)}</TD>
                <TD className="text-dark-5">{r.method.replace('_', ' ').toLowerCase()}</TD>
                <TD className="text-right">{formatAmount(r.amount, r.currency)}</TD>
                <TD className="text-right">{formatAmount(r.amountAllocated, r.currency)}</TD>
                <TD className="text-right font-medium">{formatAmount(r.unallocated, r.currency)}</TD>
                <TD><StatusBadge status={r.status} /></TD>
              </TR>
            ))}
            {!q.isLoading && !q.data?.items.length && <EmptyRow cols={8}>No receipts recorded.</EmptyRow>}
          </tbody>
        </Table>
        <Pager {...list.pager} total={q.data?.total ?? 0} noun={['receipt', 'receipts']} />
      </Card>
    </>
  );
}
