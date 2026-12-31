'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, debtorLabel, OpenItem, RemittanceDetail } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function RemittancePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['ar-remittance', id], queryFn: () => api<RemittanceDetail>(`/ar/remittances/${id}`) });
  const r = q.data;
  const debtorQs = r ? (r.party === 'PAYER' ? `payerId=${r.payerId}` : `patientRef=${encodeURIComponent(r.patientRef ?? '')}`) : '';
  const open = useQuery({ queryKey: ['ar-open', r?.companyId, debtorQs], enabled: !!r && Number(r.unallocated) > 0, queryFn: () => api<OpenItem[]>(`/ar/open-items?companyId=${r?.companyId}&${debtorQs}`) });
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const refresh = () => { qc.invalidateQueries({ queryKey: ['ar-remittance', id] }); qc.invalidateQueries({ queryKey: ['ar-open'] }); qc.invalidateQueries({ queryKey: ['ar-remittances'] }); };
  const match = useMutation({ mutationFn: () => api(`/ar/remittances/${id}/auto-match`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const allocate = useMutation({
    mutationFn: () => api(`/ar/remittances/${id}/allocations`, { method: 'POST', body: JSON.stringify({ allocations: Object.entries(amounts).filter(([, v]) => Number(v) > 0).map(([itemId, amount]) => ({ itemId, amount })) }) }),
    onSuccess: () => { setAmounts({}); refresh(); },
  });
  const reverse = useMutation({ mutationFn: (aId: string) => api(`/ar/allocations/${aId}/reverse`, { method: 'POST', body: JSON.stringify({ reason }) }), onSuccess: () => { setReason(''); refresh(); } });
  const err = q.error ?? match.error ?? allocate.error ?? reverse.error;

  return (
    <>
      <PageTitle title={r ? `Remittance ${r.reference}` : 'Remittance'} crumbs={[{ label: 'Remittances', href: '/ar/remittances' }, { label: r?.reference ?? '…' }]} action={r ? <StatusBadge status={r.status} /> : null} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {r && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 2xl:col-span-8">
            <Card>
              <CardHeader title="Advice lines" subtitle="What the payer said it paid, and how much of it matched an open item" action={r.lines.length ? <Button size="sm" variant="outline" disabled={match.isPending} onClick={() => match.mutate()}>Re-run matching</Button> : null} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>#</TH><TH>Invoice</TH><TH>Line</TH><TH>Claim</TH><TH className="text-right">Advised</TH><TH className="text-right">Matched</TH><TH>Note</TH></tr></THead>
                  <tbody>
                    {r.lines.map((l) => (
                      <TR key={l.id}>
                        <TD>{l.lineNo}</TD><TD className="font-medium">{l.invoiceNumber}</TD><TD>{l.sourceLineId ?? <span className="text-dark-5">invoice</span>}</TD><TD>{l.claimNumber ?? '—'}</TD>
                        <TD className="text-right">{formatAmount(l.amount, r.currency)}</TD>
                        <TD className="text-right">{formatAmount(l.matchedAmount, r.currency)}</TD>
                        <TD className="max-w-[320px] whitespace-normal text-xs">{l.matchNote ? <span className="text-amber">{l.matchNote}</span> : Number(l.matchedAmount) === Number(l.amount) ? <StatusBadge status="MATCHED" /> : '—'}</TD>
                      </TR>
                    ))}
                    {!r.lines.length && <EmptyRow cols={7}>No advice: allocate manually below.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Allocations" subtitle="Each allocation moves cash from unapplied receipts to the debtor's control account" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Invoice</TH><TH>Line</TH><TH className="text-right">Amount</TH><TH>Posted</TH><TH>State</TH><TH /></tr></THead>
                  <tbody>
                    {r.allocations.map((a) => (
                      <TR key={a.id}>
                        <TD><Link className="text-primary" href={`/ar/invoices/${a.item.invoice.id}`}>{a.item.invoice.invoiceNumber}</Link></TD>
                        <TD>{a.item.line.sourceLineId}<span className="ml-1 text-xs text-dark-5">{a.item.line.serviceLine}</span></TD>
                        <TD className="text-right">{formatAmount(a.amount, r.currency)}</TD>
                        <TD><Link className="text-primary" href={`/journals/${a.journalId}`}>{formatDate(a.createdAt)}</Link></TD>
                        <TD>{a.reversedAt ? <StatusBadge status="REVERSED" label={`Reversed: ${a.reversalReason}`} /> : <StatusBadge status="POSTED" label="Applied" />}</TD>
                        <TD className="text-right">{!a.reversedAt && <Button size="sm" variant="ghost" disabled={reason.length < 3 || reverse.isPending} onClick={() => reverse.mutate(a.id)} title="Needs ar:approve">Reverse</Button>}</TD>
                      </TR>
                    ))}
                    {!r.allocations.length && <EmptyRow cols={6}>Nothing allocated yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
              {r.allocations.some((a) => !a.reversedAt) && <CardBody className="border-t border-stroke dark:border-stroke-dark"><input className="input" placeholder="Reason for reversing an allocation (approver only)" value={reason} onChange={(e) => setReason(e.target.value)} /></CardBody>}
            </Card>
          </div>
          <div className="col-span-12 grid gap-6 md:grid-cols-2 2xl:col-span-4 2xl:block 2xl:space-y-6">
            <Card>
              <CardHeader title={debtorLabel(r)} />
              <CardBody>
                <dl className="space-y-3 text-sm">
                  {[['Received', r.amount], ['Allocated', r.amountAllocated], ['Unapplied', r.unallocated]].map(([k, v]) => <div key={k} className="flex justify-between"><dt>{k}</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(v, r.currency)}</dd></div>)}
                  <div className="flex justify-between border-t border-stroke pt-3 dark:border-stroke-dark"><dt>Value date</dt><dd className="text-dark dark:text-white">{formatDate(r.receivedDate)}</dd></div>
                  <div className="flex justify-between"><dt>Method</dt><dd className="text-dark dark:text-white">{r.method.replace('_', ' ').toLowerCase()}</dd></div>
                  {r.paymentReference && <div className="flex justify-between"><dt>Payment reference</dt><dd className="font-mono text-dark dark:text-white">{r.paymentReference}</dd></div>}
                  {r.journalId && <div className="flex justify-between"><dt>Receipt posting</dt><dd><Link className="text-primary" href={`/journals/${r.journalId}`}>View journal</Link></dd></div>}
                </dl>
              </CardBody>
            </Card>
            {Number(r.unallocated) > 0 && (
              <Card>
                <CardHeader title="Allocate manually" subtitle={`${formatAmount(r.unallocated, r.currency)} unapplied`} />
                <CardBody className="space-y-2">
                  {open.data?.map((o) => (
                    <div key={o.id} className="flex items-center gap-2 text-sm">
                      <span className="flex-1"><b className="text-dark dark:text-white">{o.invoice.invoiceNumber}</b> L{o.line.lineNo} · open {formatAmount(o.open, '')}</span>
                      <input className="input w-28" placeholder="0.00" value={amounts[o.id] ?? ''} onChange={(e) => setAmounts({ ...amounts, [o.id]: e.target.value })} aria-label={`Amount for ${o.invoice.invoiceNumber}`} />
                    </div>
                  ))}
                  {!open.data?.length && <p className="text-sm">No open items for this debtor.</p>}
                  <Button className="mt-2 w-full" disabled={!Object.values(amounts).some((v) => Number(v) > 0) || allocate.isPending} onClick={() => allocate.mutate()}>Allocate</Button>
                </CardBody>
              </Card>
            )}
          </div>
        </div>
      )}
    </>
  );
}
