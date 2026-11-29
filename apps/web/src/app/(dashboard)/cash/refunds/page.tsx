'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, Payer, RefundCandidate, RefundRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function Refunds() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const cands = useQuery({ queryKey: ['cash-refund-candidates', companyId], enabled, queryFn: () => api<RefundCandidate[]>(`/cash/refunds/candidates?companyId=${companyId}`) });
  const list = useQuery({ queryKey: ['cash-refunds', companyId], enabled, queryFn: () => api<RefundRow[]>(`/cash/refunds?companyId=${companyId}`) });
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const [f, setF] = useState({ remittanceId: '', amount: '', reason: '' });
  const [pay, setPay] = useState<Record<string, string>>({});
  const refresh = () => ['cash-refunds', 'cash-refund-candidates', 'cash-position'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({ mutationFn: () => api('/cash/refunds', { method: 'POST', body: JSON.stringify(f) }), onSuccess: () => { setF({ remittanceId: '', amount: '', reason: '' }); refresh(); } });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const payerName = (id: string | null) => payers.data?.find((p) => p.id === id)?.name;
  const chosen = cands.data?.find((c) => c.id === f.remittanceId);
  const err = cands.error ?? list.error ?? create.error ?? act.error;

  return (
    <>
      <PageTitle title="Refunds of unapplied cash" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Refunds' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Refunds" subtitle="Raised by AR, approved by a second person, paid by treasury. Only a paid refund posts (DR unapplied receipts / CR bank)" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Refund</TH><TH>Receipt</TH><TH>Reason</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(list.data ?? []).map((r) => (
                  <TR key={r.id}>
                    <TD className="font-medium text-dark dark:text-white">{r.refundNo}<div className="text-xs font-normal">{formatDate(r.createdAt)} · {r.method.replace('_', ' ').toLowerCase()}</div></TD>
                    <TD>{r.receipt?.reference}<div className="text-xs">{r.receipt?.party === 'PATIENT' ? `Patient ${r.receipt.patientRef ?? ''}` : 'Payer'}</div></TD>
                    <TD className="max-w-[220px] whitespace-normal text-xs">{r.reason}{r.failureReason && <div className="text-red">{r.failureReason}</div>}</TD>
                    <TD className="text-right">{formatAmount(r.amount, '')}</TD>
                    <TD><StatusBadge status={r.status} />{r.bankReference && <div className="mt-0.5 text-xs">{r.bankReference}</div>}</TD>
                    <TD className="text-right">
                      <div className="flex justify-end gap-2">
                        {r.status === 'DRAFT' && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/refunds/${r.id}/approve` })}>Approve</Button>}
                        {(r.status === 'DRAFT' || r.status === 'APPROVED') && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/refunds/${r.id}/reject`, body: { reason: 'Not supported by the account history' } })}>Reject</Button>}
                        {r.status === 'APPROVED' && (
                          <>
                            <input className="input h-8 w-28 text-xs" placeholder="Bank ref" value={pay[r.id] ?? ''} onChange={(e) => setPay({ ...pay, [r.id]: e.target.value })} />
                            <Button size="sm" variant="success" disabled={act.isPending || !pay[r.id]} onClick={() => act.mutate({ path: `/cash/refunds/${r.id}/result`, body: { result: 'PAID', bankReference: pay[r.id] } })}>Paid</Button>
                            <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/refunds/${r.id}/result`, body: { result: 'FAILED', reason: 'Rejected by the bank' } })}>Failed</Button>
                          </>
                        )}
                        {r.status === 'PAID' && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/refunds/${r.id}/result`, body: { result: 'RETURNED', reason: 'Returned by the bank' } })}>Returned</Button>}
                      </div>
                    </TD>
                  </TR>
                ))}
                {!list.isLoading && !list.data?.length && <EmptyRow cols={6}>No refunds yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Raise a refund" subtitle="Only cash that is unapplied and not already in a refund" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">Receipt</label><select className="input" value={f.remittanceId} onChange={(e) => setF({ ...f, remittanceId: e.target.value })}><option value="">Select…</option>{(cands.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.reference} · {c.party === 'PATIENT' ? `patient ${c.patientRef ?? ''}` : payerName(c.payerId) ?? 'payer'} · {formatAmount(c.available, c.currency)}</option>)}</select></div>
            {chosen && <p className="text-xs">Received {formatDate(chosen.receivedDate)}; {formatAmount(chosen.available, chosen.currency)} available.</p>}
            <div><label className="label">Amount</label><input className="input" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></div>
            <div><label className="label">Reason</label><input className="input" placeholder="Overpayment on discharge" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></div>
            <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={!f.remittanceId || !f.amount || f.reason.length < 3 || create.isPending} onClick={() => create.mutate()}>Submit for approval</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
