'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Wallet, Receipt, ListOrdered, AlertTriangle } from 'lucide-react';
import { api, PaymentPriority } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** Weekly payment-priority list: statutory, salaries, doctors' fees, then suppliers, against the cash available. */
export default function PaymentPriorityPage() {
  const { companyId } = useCompany();
  const [from, setFrom] = useState('');
  const q = useQuery({ queryKey: ['treasury-payment-plan', companyId, from], enabled: !!companyId, queryFn: () => api<PaymentPriority>(`/treasury/payment-plan?companyId=${companyId}${from ? `&from=${from}` : ''}`) });
  const p = q.data;
  const ccy = p?.currency ?? 'KES';
  return (
    <>
      <PageTitle title="Payment planning" crumbs={[{ label: 'Treasury' }, { label: 'Payment planning' }]} action={<label className="flex items-center gap-2 text-sm">Week from<input className="input h-9 w-40 py-1" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="Week from" /></label>} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {p && (
        <>
          <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat icon={Wallet} tone="#BE185D" label="Cash available" value={formatAmount(p.available, ccy)} hint={`book cash ${formatAmount(p.cash, ccy)} + expected receipts ${formatAmount(p.expectedReceipts, ccy)}`} />
            <Stat icon={ListOrdered} tone="#0B65B9" label={`Due ${formatDate(p.from)} to ${formatDate(p.to)}`} value={formatAmount(p.totalDue, ccy)} hint={`${p.payments.length} payments`} />
            <Stat icon={Receipt} tone="#22AD5C" label="Fits in cash" value={formatAmount(p.fitsTotal, ccy)} hint="in priority order, without skipping" />
            <Stat icon={AlertTriangle} tone="#F59460" label="Shortfall" value={formatAmount(p.shortfall, ccy)} hint={Number(p.shortfall) > 0 ? 'payments below the line wait' : 'everything due fits'} />
          </div>
          <div className="grid grid-cols-12 gap-6">
            <Card className="col-span-12 xl:col-span-4">
              <CardHeader title="By category" subtitle="In the order they are paid" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Category</TH><TH className="text-right">Due</TH><TH className="text-right">Fits</TH></tr></THead>
                  <tbody>{p.byCategory.map((c) => <TR key={c.category}><TD>{c.label}<div className="text-xs text-dark-5">{c.count} item{c.count === 1 ? '' : 's'}</div></TD><TD className="text-right">{formatAmount(c.amount, ccy)}</TD><TD className="text-right">{formatAmount(c.fits, ccy)}</TD></TR>)}</tbody>
                </Table>
              </div>
            </Card>
            <Card className="col-span-12 xl:col-span-8">
              <CardHeader title="Priority list" subtitle="Then the oldest due date, then the smallest amount. Once one does not fit, nothing after it is marked as fitting." />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>#</TH><TH>Payment</TH><TH>Due</TH><TH className="text-right">Amount</TH><TH className="text-right">Running total</TH><TH>Fits</TH></tr></THead>
                  <tbody>
                    {p.payments.map((x) => (
                      <TR key={`${x.category}-${x.ref}`}>
                        <TD>{x.rank}</TD>
                        <TD>{x.payee}<div className="text-xs text-dark-5">{p.byCategory.find((c) => c.category === x.category)?.label} · {x.ref}</div></TD>
                        <TD>{formatDate(x.dueDate)}</TD>
                        <TD className="text-right">{formatAmount(x.amount, ccy)}</TD>
                        <TD className="text-right">{formatAmount(x.cumulative, ccy)}</TD>
                        <TD>{x.fits ? <StatusBadge status="OK" label="Fits" /> : <StatusBadge status="HELD" label="Waits" />}</TD>
                      </TR>
                    ))}
                    {!p.payments.length && <EmptyRow cols={6}>Nothing is due this week.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
