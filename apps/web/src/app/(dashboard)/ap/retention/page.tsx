'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, RetentionHeldRow, RetentionReleaseRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function Retention() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const held = useQuery({ queryKey: ['ap-retention', companyId], enabled, queryFn: () => api<RetentionHeldRow[]>(`/ap/retention?companyId=${companyId}`) });
  const releases = useQuery({ queryKey: ['ap-retention-releases', companyId], enabled, queryFn: () => api<RetentionReleaseRow[]>(`/ap/retention-releases?companyId=${companyId}`) });
  const [f, setF] = useState({ invoiceId: '', amount: '', reason: '' });
  const [note, setNote] = useState('');
  const refresh = () => ['ap-retention', 'ap-retention-releases', 'ap-due', 'ap-invoice'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const request = useMutation({ mutationFn: () => api(`/ap/invoices/${f.invoiceId}/retention-releases`, { method: 'POST', body: JSON.stringify({ amount: f.amount, reason: f.reason }) }), onSuccess: () => { setF({ invoiceId: '', amount: '', reason: '' }); refresh(); } });
  const decide = useMutation({ mutationFn: (x: { id: string; decision: 'APPROVED' | 'REJECTED' }) => api(`/ap/retention-releases/${x.id}/decide`, { method: 'POST', body: JSON.stringify({ decision: x.decision, note: note || undefined }) }), onSuccess: () => { setNote(''); refresh(); } });
  const chosen = held.data?.find((h) => h.id === f.invoiceId);
  const err = held.error ?? releases.error ?? request.error ?? decide.error;

  return (
    <>
      <PageTitle title="Retention" crumbs={[{ label: 'Accounts payable', href: '/ap/invoices' }, { label: 'Retention' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <div className="col-span-12 space-y-4 2xl:col-span-8 2xl:space-y-7">
          <Card>
            <CardHeader title="Retention held" subtitle="Part of each invoice held back from payment until it is released" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Supplier</TH><TH className="text-right">Retention</TH><TH className="text-right">Released</TH><TH className="text-right">Awaiting decision</TH><TH className="text-right">Still held</TH></tr></THead>
                <tbody>
                  {(held.data ?? []).map((h) => (
                    <TR key={h.id}>
                      <TD className="font-medium"><Link className="text-primary" href={`/ap/invoices/${h.id}`}>{h.invoiceNumber}</Link><div className="text-xs font-normal">{formatDate(h.invoiceDate)}</div></TD>
                      <TD>{h.supplier.name}</TD>
                      <TD className="text-right">{formatAmount(h.retention, h.currency)}</TD>
                      <TD className="text-right">{formatAmount(h.released, h.currency)}</TD>
                      <TD className="text-right">{formatAmount(h.requested, h.currency)}</TD>
                      <TD className="text-right font-medium text-dark dark:text-white">{formatAmount(h.held, h.currency)}</TD>
                    </TR>
                  ))}
                  {!held.isLoading && !held.data?.length && <EmptyRow cols={6}>No retention is being held.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Release requests" subtitle="Asked for by AP; decided by a different person. An approved release becomes payable in the next payment run." />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Reason</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH /></tr></THead>
                <tbody>
                  {(releases.data ?? []).map((r) => (
                    <TR key={r.id}>
                      <TD className="font-medium text-dark dark:text-white">{r.invoice.invoiceNumber}<div className="text-xs font-normal">{r.invoice.supplier.name} · {formatDate(r.requestedAt)}</div></TD>
                      <TD className="max-w-[260px] whitespace-normal text-xs">{r.reason}{r.decisionNote && <div className="italic">Decision: {r.decisionNote}</div>}</TD>
                      <TD className="text-right">{formatAmount(r.amount, r.invoice.currency)}</TD>
                      <TD><StatusBadge status={r.status} /></TD>
                      <TD className="text-right">
                        {r.status === 'REQUESTED' && (
                          <div className="flex justify-end gap-2">
                            <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, decision: 'APPROVED' })}>Approve</Button>
                            <Button size="sm" variant="ghost" disabled={decide.isPending || note.length < 3} title="Write a reason below first" onClick={() => decide.mutate({ id: r.id, decision: 'REJECTED' })}>Reject</Button>
                          </div>
                        )}
                      </TD>
                    </TR>
                  ))}
                  {!releases.isLoading && !releases.data?.length && <EmptyRow cols={5}>No release requests yet.</EmptyRow>}
                </tbody>
              </Table>
              <div className="mt-3 max-w-md"><input aria-label="Decision note" className="input" placeholder="Decision note (required to reject)" value={note} onChange={(e) => setNote(e.target.value)} /></div>
            </div>
          </Card>
        </div>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Ask for a release" subtitle="For example when the defects liability period ends" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label" htmlFor="rr-inv">Invoice</label><select id="rr-inv" className="input" value={f.invoiceId} onChange={(e) => setF({ ...f, invoiceId: e.target.value })}><option value="">Select…</option>{(held.data ?? []).map((h) => <option key={h.id} value={h.id}>{h.invoiceNumber} · {h.supplier.name} · held {formatAmount(h.held, h.currency)}</option>)}</select></div>
            {chosen && <p className="text-xs">{formatAmount(chosen.held, chosen.currency)} held, {formatAmount(chosen.requested, chosen.currency)} already asked for.</p>}
            <div><label className="label" htmlFor="rr-amt">Amount</label><input id="rr-amt" className="input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></div>
            <div><label className="label" htmlFor="rr-why">Reason</label><input id="rr-why" className="input" placeholder="Defects period ended 30 Nov 2026" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></div>
            <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={!f.invoiceId || !f.amount || f.reason.length < 3 || request.isPending} onClick={() => request.mutate()}>Submit for approval</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
