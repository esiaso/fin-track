'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Smartphone, TriangleAlert } from 'lucide-react';
import { api, C2bList } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount } from '@/lib/utils';

const today = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const weekAgo = () => new Date(Date.now() + 3 * 3600_000 - 6 * 86_400_000).toISOString().slice(0, 10);
const STATE_LABEL: Record<string, string> = { MATCHED: 'Receipted', NO_RECEIPT: 'No receipt', AMOUNT_DIFFERS: 'Amount differs' };

export default function MpesaCollectionsPage() {
  const { companyId } = useCompany();
  const [from, setFrom] = useState(weekAgo());
  const [to, setTo] = useState(today());
  const [unmatched, setUnmatched] = useState(false);
  const q = useQuery({ queryKey: ['c2b', companyId, from, to, unmatched], enabled: !!companyId, queryFn: () => api<C2bList>(`/banking/collections?companyId=${companyId}&from=${from}&to=${to}${unmatched ? '&unmatched=true' : ''}`) });
  const s = q.data?.summary;
  const paged = usePagedRows(q.data?.items, `${from} ${to} ${unmatched}`);
  return (
    <>
      <PageTitle title="M-PESA paybill" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'M-PESA paybill' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <input type="date" className="input w-auto" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span className="text-sm text-dark-5">to</span>
        <input type="date" className="input w-auto" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} />
        <label className="ml-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={unmatched} onChange={(e) => setUnmatched(e.target.checked)} /> Only those without a matching receipt</label>
      </div>
      <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-3 2xl:gap-7">
        <Stat icon={Smartphone} tone="#5750F1" label="Paid in by M-PESA" value={formatAmount(s?.total)} hint={s ? `${s.payments} payment(s) M-PESA confirmed` : undefined} />
        <Stat icon={CheckCircle2} tone="#219653" label="Receipted" value={String(s?.matched ?? '—')} hint="a FinTrack receipt carries the M-PESA code and amount" />
        <Stat icon={TriangleAlert} tone="#D34053" label="Not receipted" value={formatAmount(s?.unmatchedValue)} hint={s ? `${s.unmatched} payment(s) with no receipt or a different amount` : undefined} />
      </div>
      <Card>
        <CardHeader title="Paybill payments" subtitle="Each payment Daraja confirmed to FinTrack, matched to the receipt whose number is the M-PESA transaction code. Newest first." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>M-PESA code</TH><TH>Paid</TH><TH>Payer</TH><TH>Account no.</TH><TH className="text-right">Amount</TH><TH>Receipt</TH></tr></THead>
            <tbody>
              {paged.rows.map((i) => (
                <TR key={i.id} data-testid={`c2b-${i.transId}`}>
                  <TD className="font-medium text-dark dark:text-white">{i.transId}<div className="text-xs font-normal text-dark-5">{i.shortCode}</div></TD>
                  <TD className="text-xs">{new Date(i.paidAt).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}</TD>
                  <TD>{i.payerName ?? '—'}<div className="text-xs text-dark-5">{i.msisdn ?? ''}</div></TD>
                  <TD>{i.billRef ?? '—'}</TD>
                  <TD className="text-right">{formatAmount(i.amount, '')}</TD>
                  <TD><StatusBadge status={i.state} label={STATE_LABEL[i.state]} />{i.receipt && i.state !== 'MATCHED' ? <div className="text-xs text-dark-5">receipt {formatAmount(i.receipt.amount, '')}</div> : null}{i.receipt?.facility ? <div className="text-xs text-dark-5">{i.receipt.facility}</div> : null}</TD>
                </TR>
              ))}
              {!q.data?.items.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'No paybill payments for these dates.'}</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['payment', 'payments']} />
        </div>
      </Card>
    </>
  );
}
