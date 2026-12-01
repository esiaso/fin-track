'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, GoodsReturnRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const LABEL: Record<GoodsReturnRow['status'], string> = { NOT_INVOICED: 'Not invoiced', AWAITING_CREDIT: 'Awaiting credit note', CREDITED: 'Credited', CLOSED: 'Closed' };

export default function Returns() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [status, setStatus] = useState('');
  const [note, setNote] = useState('');
  const list = useQuery({ queryKey: ['ap-returns', companyId, status], enabled: !!companyId, queryFn: () => api<GoodsReturnRow[]>(`/ap/returns?companyId=${companyId}${status ? `&status=${status}` : ''}`) });
  const close = useMutation({ mutationFn: (id: string) => api(`/ap/returns/${id}/close`, { method: 'POST', body: JSON.stringify({ note }) }), onSuccess: () => { setNote(''); ['ap-returns', 'ap-invoices', 'ap-due'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); } });
  const err = list.error ?? close.error;

  return (
    <>
      <PageTitle title="Purchase returns" crumbs={[{ label: 'Accounts payable', href: '/ap/invoices' }, { label: 'Purchase returns' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <Card>
        <CardHeader
          title="Goods sent back to suppliers"
          subtitle="From SupplyTrack. If the goods were already invoiced, the invoice is held from payment until the supplier's credit note posts, or an approver closes the return."
          action={<select aria-label="Status" className="input h-9 w-48" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{Object.entries(LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>}
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Return</TH><TH>Supplier · PO</TH><TH>Items</TH><TH className="text-right">Credit expected</TH><TH>Invoices held</TH><TH>Status</TH><TH /></tr></THead>
            <tbody>
              {(list.data ?? []).map((r) => (
                <TR key={r.id}>
                  <TD className="font-medium text-dark dark:text-white">{r.returnNumber}<div className="text-xs font-normal">{formatDate(r.returnDate)}{r.reason ? ` · ${r.reason}` : ''}</div></TD>
                  <TD>{r.po.supplier.name}<div className="text-xs">PO {r.po.poNumber}</div></TD>
                  <TD className="max-w-[240px] whitespace-normal text-xs">{r.lines.map((l) => <div key={l.id}>{Number(l.qtyReturned)} × {l.poLine.description}{Number(l.qtyInvoiced) > 0 ? ` (${Number(l.qtyInvoiced)} invoiced)` : ''}</div>)}</TD>
                  <TD className="text-right">{Number(r.creditExpected) > 0 ? formatAmount(r.creditExpected, r.po.currency) : '—'}{r.creditNote && <div className="text-xs">Credit note <Link className="text-primary" href={`/ap/invoices/${r.creditNote.id}`}>{r.creditNote.invoiceNumber}</Link></div>}</TD>
                  <TD className="text-xs">{r.heldInvoices.length ? r.heldInvoices.map((i) => <div key={i.id}><Link className="text-primary" href={`/ap/invoices/${i.id}`}>{i.invoiceNumber}</Link>{i.controlState !== 'NONE' ? ' (on hold)' : ''}</div>) : '—'}</TD>
                  <TD><StatusBadge status={r.status === 'AWAITING_CREDIT' ? 'ON_HOLD' : r.status === 'CREDITED' ? 'SETTLED' : r.status === 'CLOSED' ? 'CLOSED' : 'POSTED'} label={LABEL[r.status]} />{r.closeNote && <div className="mt-0.5 text-xs italic">{r.closeNote}</div>}</TD>
                  <TD className="text-right">{r.status === 'AWAITING_CREDIT' && <Button size="sm" variant="outline" disabled={note.length < 3 || close.isPending} title="Write a reason below first" onClick={() => close.mutate(r.id)}>Close without credit</Button>}</TD>
                </TR>
              ))}
              {!list.isLoading && !list.data?.length && <EmptyRow cols={7}>No purchase returns.</EmptyRow>}
            </tbody>
          </Table>
          <div className="mt-3 max-w-md"><input aria-label="Reason for closing" className="input" placeholder="Reason for closing without a credit note (e.g. goods replaced)" value={note} onChange={(e) => setNote(e.target.value)} /></div>
        </div>
      </Card>
    </>
  );
}
