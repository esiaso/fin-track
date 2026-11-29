'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ArInvoiceDetail, ArItemRow, Party } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

type Action = { kind: 'transfer' | 'writeoff'; item: ArItemRow } | null;

export default function ArInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['ar-invoice', id], queryFn: () => api<ArInvoiceDetail>(`/ar/invoices/${id}`) });
  const [action, setAction] = useState<Action>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [patientRef, setPatientRef] = useState('');
  const [dispute, setDispute] = useState<{ party: Party; amount: string; reason: string }>({ party: 'PAYER', amount: '', reason: '' });
  const [resolution, setResolution] = useState('');
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['ar-invoice', id] });
    qc.invalidateQueries({ queryKey: ['ar-invoices'] });
  };
  const done = () => { setAction(null); setAmount(''); setReason(''); refresh(); };
  const transfer = useMutation({ mutationFn: (it: ArItemRow) => api(`/ar/items/${it.id}/transfer-to-patient`, { method: 'POST', body: JSON.stringify({ amount, reason, ...(patientRef ? { patientRef } : {}) }) }), onSuccess: done });
  const writeOff = useMutation({ mutationFn: (it: ArItemRow) => api('/ar/write-offs', { method: 'POST', body: JSON.stringify({ itemId: it.id, amount, reason }) }), onSuccess: done });
  const openDispute = useMutation({ mutationFn: () => api(`/ar/invoices/${id}/disputes`, { method: 'POST', body: JSON.stringify(dispute) }), onSuccess: () => { setDispute({ party: 'PAYER', amount: '', reason: '' }); refresh(); } });
  const resolve = useMutation({ mutationFn: (dId: string) => api(`/ar/disputes/${dId}/resolve`, { method: 'POST', body: JSON.stringify({ resolution }) }), onSuccess: () => { setResolution(''); refresh(); } });
  const inv = q.data;
  const err = q.error ?? transfer.error ?? writeOff.error ?? openDispute.error ?? resolve.error;
  const lineNo = (lineId: string) => inv?.lines.find((l) => l.id === lineId)?.lineNo;
  const receipts = (inv?.items ?? []).flatMap((it) => it.allocations.map((a) => ({ ...a, party: it.party, lineNo: lineNo(it.lineId) })));
  const rejected = (it: ArItemRow) => it.claimLines.reduce((a, c) => a + Number(c.rejectedAmount), 0) - Number(it.amountTransferred);

  return (
    <>
      <PageTitle
        title={inv ? `Invoice ${inv.invoiceNumber}` : 'Debtor invoice'}
        crumbs={[{ label: 'Debtor invoices', href: '/ar/invoices' }, { label: inv?.invoiceNumber ?? '…' }]}
        action={inv ? <div className="flex gap-2">{inv.status === 'REVERSED' ? <StatusBadge status="REVERSED" label="Superseded" /> : Number(inv.open) === 0 ? <StatusBadge status="SETTLED" /> : <StatusBadge status="POSTED" label={`Open ${formatAmount(inv.open, inv.currency)}`} />}</div> : null}
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {inv && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 2xl:col-span-8">
            <Card>
              <CardHeader title={inv.payer?.name ?? 'Self-pay patient'} subtitle={`${inv.debtorType.replace(/_/g, ' ').toLowerCase()} · CliniTrack ${inv.sourceEntityId} v${inv.sourceVersion}${inv.encounterRef ? ` · encounter ${inv.encounterRef}` : ''}`} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>#</TH><TH>Service</TH><TH className="text-right">Amount</TH><TH className="text-right">Payer</TH><TH className="text-right">Patient</TH></tr></THead>
                  <tbody>
                    {inv.lines.map((l) => {
                      const share = (p: Party) => inv.items.filter((i) => i.lineId === l.id && i.party === p && !i.transferredFromId).reduce((a, i) => a + Number(i.amount), 0);
                      return (
                        <TR key={l.id}>
                          <TD>{l.lineNo}</TD>
                          <TD>{l.serviceLine}<span className="block text-xs text-dark-5">{l.sourceLineId}{l.doctorRef ? ` · ${l.doctorRef}` : ''}</span></TD>
                          <TD className="text-right">{formatAmount(l.amount, inv.currency)}</TD>
                          <TD className="text-right">{formatAmount(share('PAYER').toFixed(2), inv.currency)}</TD>
                          <TD className="text-right">{formatAmount(share('PATIENT').toFixed(2), inv.currency)}</TD>
                        </TR>
                      );
                    })}
                  </tbody>
                </Table>
              </div>
            </Card>

            <Card>
              <CardHeader title="Receivable items" subtitle="One item per line and responsible party. Claims, receipts and adjustments all settle these items." />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Line</TH><TH>Party</TH><TH className="text-right">Amount</TH><TH className="text-right">Received</TH><TH className="text-right">Adjusted</TH><TH className="text-right">Open</TH><TH>Status</TH></tr></THead>
                  <tbody>
                    {inv.items.map((it) => {
                      const adjusted = Number(it.amountCredited) + Number(it.amountWrittenOff) + Number(it.amountTransferred);
                      const canTransfer = it.party === 'PAYER' && rejected(it) > 0 && Number(it.open) > 0;
                      const canWriteOff = Number(it.open) > 0 && it.controlState !== 'DISPUTED' && it.status !== 'REVERSED';
                      return (
                        <TR key={it.id}>
                          <TD>{lineNo(it.lineId)}</TD>
                          <TD>
                            {it.party === 'PAYER' ? 'Payer' : `Patient ${it.patientRef}`}
                            <span className="block text-xs text-dark-5">due {formatDate(it.dueDate)}{it.transferredFromId ? ' · transferred' : ''}</span>
                          </TD>
                          <TD className="text-right">{formatAmount(it.amount, it.currency)}</TD>
                          <TD className="text-right">{formatAmount(it.amountSettled, it.currency)}</TD>
                          <TD className="text-right" title={`Credited ${it.amountCredited} · written off ${it.amountWrittenOff} · moved to patient ${it.amountTransferred}`}>{adjusted ? formatAmount(adjusted.toFixed(2), it.currency) : '—'}</TD>
                          <TD className="text-right font-semibold">{formatAmount(it.open, it.currency)}</TD>
                          <TD>
                            <div className="flex flex-wrap items-center gap-1"><StatusBadge status={it.status} />{it.controlState !== 'NONE' && <StatusBadge status={it.controlState} />}</div>
                            {(canTransfer || canWriteOff) && (
                              <div className="mt-1.5 flex gap-3 text-xs font-medium">
                                {canTransfer && <button className="text-primary hover:underline" onClick={() => { setAction({ kind: 'transfer', item: it }); setAmount(Math.min(rejected(it), Number(it.open)).toFixed(2)); }}>To patient</button>}
                                {canWriteOff && <button className="text-dark-5 hover:text-red hover:underline" onClick={() => { setAction({ kind: 'writeoff', item: it }); setAmount(it.open); }}>Write off</button>}
                              </div>
                            )}
                          </TD>
                        </TR>
                      );
                    })}
                  </tbody>
                </Table>
              </div>
              {action && (
                <CardBody className="border-t border-stroke dark:border-stroke-dark">
                  <p className="mb-3 text-sm font-medium text-dark dark:text-white">
                    {action.kind === 'transfer' ? `Transfer the payer-rejected amount on line ${lineNo(action.item.lineId)} to the patient` : `Request write-off on line ${lineNo(action.item.lineId)} (a second person approves)`}
                  </p>
                  <div className="grid gap-3 sm:grid-cols-4">
                    <input className="input" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount" />
                    {action.kind === 'transfer' && <input className="input" placeholder={inv.patientRef ?? 'Patient reference'} value={patientRef} onChange={(e) => setPatientRef(e.target.value)} aria-label="Patient reference" />}
                    <input className="input sm:col-span-2" placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
                  </div>
                  <div className="mt-3 flex gap-2">
                    <Button disabled={reason.length < 3 || transfer.isPending || writeOff.isPending} onClick={() => (action.kind === 'transfer' ? transfer.mutate(action.item) : writeOff.mutate(action.item))}>{action.kind === 'transfer' ? 'Transfer' : 'Request write-off'}</Button>
                    <Button variant="outline" onClick={() => setAction(null)}>Cancel</Button>
                  </div>
                </CardBody>
              )}
            </Card>

            <Card>
              <CardHeader title="Receipts applied" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Received</TH><TH>Reference</TH><TH>Line</TH><TH>Party</TH><TH className="text-right">Amount</TH><TH>State</TH></tr></THead>
                  <tbody>
                    {receipts.map((a) => (
                      <TR key={a.id}><TD>{formatDate(a.remittance.receivedDate)}</TD><TD>{a.remittance.reference}</TD><TD>{a.lineNo}</TD><TD>{a.party === 'PAYER' ? 'Payer' : 'Patient'}</TD><TD className="text-right">{formatAmount(a.amount, inv.currency)}</TD><TD>{a.reversedAt ? <StatusBadge status="REVERSED" /> : <StatusBadge status="POSTED" label="Applied" />}</TD></TR>
                    ))}
                    {!receipts.length && <EmptyRow cols={6}>No receipts applied yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>

          <div className="col-span-12 grid gap-6 md:grid-cols-2 2xl:col-span-4 2xl:block 2xl:space-y-6">
            <Card>
              <CardHeader title="Summary" />
              <CardBody>
                <dl className="space-y-3 text-sm">
                  <div className="flex justify-between"><dt>Invoice date</dt><dd className="text-dark dark:text-white">{formatDate(inv.invoiceDate)}</dd></div>
                  <div className="flex justify-between"><dt>Total</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(inv.total, inv.currency)}</dd></div>
                  <div className="flex justify-between"><dt>Open</dt><dd className="font-semibold text-dark dark:text-white">{formatAmount(inv.open, inv.currency)}</dd></div>
                  {inv.patientRef && <div className="flex justify-between"><dt>Patient ref</dt><dd className="text-dark dark:text-white">{inv.patientRef}</dd></div>}
                  {inv.memberRef && <div className="flex justify-between"><dt>Member ref</dt><dd className="text-dark dark:text-white">{inv.memberRef}</dd></div>}
                  {inv.journalId && <div className="flex justify-between"><dt>Revenue posting</dt><dd><Link className="text-primary" href={`/journals/${inv.journalId}`}>View journal</Link></dd></div>}
                  {inv.versions.length > 1 && (
                    <div className="border-t border-stroke pt-3 dark:border-stroke-dark">
                      <dt className="mb-2">Versions</dt>
                      {inv.versions.map((v) => <dd key={v.id} className="flex justify-between"><Link className="text-primary" href={`/ar/invoices/${v.id}`}>v{v.sourceVersion}</Link><span>{formatAmount(v.total, inv.currency)} <StatusBadge status={v.status} className="ml-1" /></span></dd>)}
                    </div>
                  )}
                </dl>
              </CardBody>
            </Card>

            <Card>
              <CardHeader title="Claims" />
              <CardBody className="space-y-3 text-sm">
                {inv.claims.map((c) => (
                  <div key={c.id} className="rounded-lg border border-stroke p-3 dark:border-stroke-dark">
                    <div className="flex items-center justify-between"><span className="font-medium text-dark dark:text-white">{c.claimNumber}</span><StatusBadge status={c.status} /></div>
                    <div className="mt-2 grid grid-cols-3 gap-2 text-xs"><span>Claimed<br /><b className="text-dark dark:text-white">{formatAmount(c.claimedAmount, '')}</b></span><span>Approved<br /><b className="text-dark dark:text-white">{formatAmount(c.approvedAmount, '')}</b></span><span>Rejected<br /><b className="text-red">{formatAmount(c.rejectedAmount, '')}</b></span></div>
                  </div>
                ))}
                {!inv.claims.length && <p>No claim submitted for this invoice.</p>}
              </CardBody>
            </Card>

            <Card>
              <CardHeader title="Disputes" />
              <CardBody className="space-y-3 text-sm">
                {inv.disputes.map((x) => (
                  <div key={x.id} className="rounded-lg border border-stroke p-3 dark:border-stroke-dark">
                    <div className="flex items-center justify-between"><span className="font-medium text-dark dark:text-white">{x.party === 'PAYER' ? 'Payer' : 'Patient'} · {formatAmount(x.amount, inv.currency)}</span><StatusBadge status={x.status === 'OPEN' ? 'DISPUTED' : 'RESOLVED'} label={x.status === 'OPEN' ? 'Open' : 'Resolved'} /></div>
                    <p className="mt-1">{x.reason}</p>
                    {x.resolution && <p className="mt-1 italic">{x.resolution}</p>}
                    {x.status === 'OPEN' && (
                      <div className="mt-2 flex gap-2"><input className="input" placeholder="Resolution" value={resolution} onChange={(e) => setResolution(e.target.value)} /><Button size="sm" variant="outline" disabled={resolution.length < 3} onClick={() => resolve.mutate(x.id)}>Resolve</Button></div>
                    )}
                  </div>
                ))}
                {inv.status !== 'REVERSED' && Number(inv.open) > 0 && (
                  <div className="space-y-2 border-t border-stroke pt-3 dark:border-stroke-dark">
                    <div className="grid grid-cols-2 gap-2">
                      <select className="input" value={dispute.party} onChange={(e) => setDispute({ ...dispute, party: e.target.value as Party })} aria-label="Party"><option value="PAYER">Payer</option><option value="PATIENT">Patient</option></select>
                      <input className="input" placeholder="Amount" value={dispute.amount} onChange={(e) => setDispute({ ...dispute, amount: e.target.value })} />
                    </div>
                    <input className="input" placeholder="What is disputed" value={dispute.reason} onChange={(e) => setDispute({ ...dispute, reason: e.target.value })} />
                    <Button className="w-full" variant="outline" disabled={dispute.reason.length < 3 || !dispute.amount || openDispute.isPending} onClick={() => openDispute.mutate()}>Record dispute</Button>
                  </div>
                )}
              </CardBody>
            </Card>

            {inv.creditNotes.length > 0 && (
              <Card>
                <CardHeader title="Credit notes" />
                <CardBody className="space-y-2 text-sm">
                  {inv.creditNotes.map((c) => <div key={c.id} className="flex justify-between"><span><Link className="text-primary" href={`/journals/${c.journalId}`}>{c.creditNumber}</Link> · {c.reason}</span><span className="text-dark dark:text-white">{formatAmount(c.total, inv.currency)}</span></div>)}
                </CardBody>
              </Card>
            )}
          </div>
        </div>
      )}
    </>
  );
}
