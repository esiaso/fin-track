'use client';

import Link from 'next/link';
import { Suspense } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api, ArInvoiceRow, Payer } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, useListParams } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

function ArInvoices() {
  const { companyId } = useCompany();
  const list = useListParams();
  const payerId = list.get('payerId');
  const search = list.get('search');
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled: !!companyId, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const qs = `companyId=${companyId}${payerId ? `&payerId=${payerId}` : ''}${search ? `&search=${encodeURIComponent(search)}` : ''}&${list.query}`;
  const q = useQuery({ queryKey: ['ar-invoices', qs], enabled: !!companyId, queryFn: () => api<{ items: ArInvoiceRow[]; total: number }>(`/ar/invoices?${qs}`), placeholderData: keepPreviousData });
  return (
    <>
      <PageTitle title="Debtor invoices" crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Invoices' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <div className="flex flex-col gap-3 border-b border-stroke px-6 py-4 sm:flex-row sm:items-center dark:border-stroke-dark">
          <select className="input sm:w-64" value={payerId} onChange={(e) => list.set({ payerId: e.target.value })} aria-label="Payer">
            <option value="">All debtors</option>
            {payers.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <input className="input sm:w-64" placeholder="Search invoice number" {...list.searchBox} />
          <span className="text-sm text-dark-5 sm:ml-auto">{q.data?.total ?? 0} invoices</span>
        </div>
        <Table>
          <THead><tr><TH>Invoice</TH><TH>Payer</TH><TH>Date</TH><TH className="text-right">Payer share</TH><TH className="text-right">Patient share</TH><TH className="text-right">Open</TH><TH>Claim</TH><TH>Status</TH></tr></THead>
          <tbody>
            {q.data?.items.map((i) => (
              <TR key={i.id}>
                <TD><Link className="font-medium text-primary" href={`/ar/invoices/${i.id}`}>{i.invoiceNumber}</Link>{i.sourceVersion > 1 && <span className="ml-2 text-xs text-dark-5">v{i.sourceVersion}</span>}</TD>
                <TD>{i.payer?.name ?? <span className="text-dark-5">Self-pay</span>}</TD>
                <TD>{formatDate(i.invoiceDate)}</TD>
                <TD className="text-right">{formatAmount(i.payerShare, i.currency)}</TD>
                <TD className="text-right">{formatAmount(i.patientShare, i.currency)}</TD>
                <TD className="text-right font-medium">{formatAmount(i.open, i.currency)}</TD>
                <TD>{i.claims.length ? <StatusBadge status={i.claims[0].status} /> : <span className="text-dark-5">—</span>}</TD>
                <TD className="space-x-1">{Number(i.open) === 0 ? <StatusBadge status="SETTLED" /> : Number(i.open) < Number(i.total) ? <StatusBadge status="PARTIALLY_SETTLED" /> : <StatusBadge status="POSTED" label="Open" />}{i.disputed && <StatusBadge status="DISPUTED" />}</TD>
              </TR>
            ))}
            {!q.isLoading && !q.data?.items.length && <EmptyRow cols={8}>No debtor invoices yet. They arrive from CliniTrack.</EmptyRow>}
          </tbody>
        </Table>
        <Pager {...list.pager} total={q.data?.total ?? 0} noun={['invoice', 'invoices']} />
      </Card>
    </>
  );
}

export default function Page() {
  return <Suspense><ArInvoices /></Suspense>;
}
