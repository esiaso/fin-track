'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api, PayablesPack } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** The payables meeting pack: what stands between supplier invoices and payment. Also in the management pack. */
export default function PayablesMeetingPage() {
  const { companyId } = useCompany();
  const q = useQuery({ queryKey: ['treasury-payables-pack', companyId], enabled: !!companyId, queryFn: () => api<PayablesPack>(`/treasury/payables-pack?companyId=${companyId}`) });
  const p = q.data;
  return (
    <>
      <PageTitle title="Payables meeting" crumbs={[{ label: 'Treasury' }, { label: 'Payables meeting' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {p && (
        <div className="space-y-6">
          <Card>
            <CardHeader title="Open match exceptions" subtitle="Invoices that do not agree with the order or the goods received" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Supplier</TH><TH>Exception</TH><TH className="text-right">Invoice total</TH><TH className="text-right">Days open</TH></tr></THead>
                <tbody>
                  {p.exceptions.map((e) => <TR key={e.id}><TD><Link className="text-primary" href={`/ap/invoices/${e.invoiceId}`}>{e.invoiceNumber}</Link></TD><TD>{e.supplier}</TD><TD><StatusBadge status="EXCEPTION" label={e.type.replace(/_/g, ' ').toLowerCase()} /><div className="max-w-md text-xs text-dark-5">{e.message}</div></TD><TD className="text-right">{formatAmount(e.total, e.currency)}</TD><TD className="text-right">{e.ageDays}</TD></TR>)}
                  {!p.exceptions.length && <EmptyRow cols={5}>No open exceptions.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Invoices on hold or disputed" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Supplier</TH><TH>State</TH><TH>Due</TH><TH className="text-right">Open</TH></tr></THead>
                <tbody>
                  {p.onHold.map((i) => <TR key={i.id}><TD><Link className="text-primary" href={`/ap/invoices/${i.id}`}>{i.invoiceNumber}</Link></TD><TD>{i.supplier}</TD><TD><StatusBadge status={i.state} /></TD><TD>{formatDate(i.dueDate)}</TD><TD className="text-right">{formatAmount(i.open, i.currency)}</TD></TR>)}
                  {!p.onHold.length && <EmptyRow cols={5}>Nothing on hold.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Goods received, not invoiced" subtitle={`At ${formatDate(p.asOf)}; the same list drives the month-end accrual`} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Order</TH><TH>Supplier</TH><TH>Item</TH><TH className="text-right">Received</TH><TH className="text-right">Invoiced</TH><TH className="text-right">Not invoiced</TH></tr></THead>
                <tbody>
                  {p.receivedNotInvoiced.map((r) => <TR key={`${r.poNumber}-${r.lineRef}`}><TD>{r.poNumber}<div className="text-xs text-dark-5">line {r.lineRef}</div></TD><TD>{r.supplier}</TD><TD>{r.description}</TD><TD className="text-right">{r.qtyReceived}</TD><TD className="text-right">{r.qtyInvoiced}</TD><TD className="text-right">{formatAmount(r.amount, r.currency)}</TD></TR>)}
                  {!p.receivedNotInvoiced.length && <EmptyRow cols={6}>Everything received has been invoiced.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
      )}
    </>
  );
}
