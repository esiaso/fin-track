'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, PayrollCreditor, PayrollLiabilityRow, PayrollRemittanceRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

export default function PayrollRemittancesPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const today = new Date().toISOString().slice(0, 10);
  const [form, setForm] = useState({ creditorId: '', reference: '', payDate: today, amount: '' });
  const [bankRef, setBankRef] = useState('');
  const enabled = !!companyId;
  const creditors = useQuery({ queryKey: ['pr-creditors', companyId], enabled, queryFn: () => api<PayrollCreditor[]>(`/payroll/creditors?companyId=${companyId}`) });
  const rems = useQuery({ queryKey: ['pr-remittances', companyId], enabled, queryFn: () => api<PayrollRemittanceRow[]>(`/payroll/remittances?companyId=${companyId}`) });
  const liabs = useQuery({
    queryKey: ['pr-liabilities', companyId, form.creditorId],
    enabled: enabled && !!form.creditorId,
    queryFn: () => api<PayrollLiabilityRow[]>(`/payroll/liabilities?companyId=${companyId}&creditorId=${form.creditorId}&openOnly=true`),
  });
  const refresh = () => ['pr-remittances', 'pr-liabilities', 'pr-summary', 'pr-schedule'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({
    mutationFn: () => api('/payroll/remittances', { method: 'POST', body: JSON.stringify({ companyId, creditorId: form.creditorId, reference: form.reference, payDate: form.payDate, ...(form.amount ? { amount: form.amount } : {}) }) }),
    onSuccess: () => { setForm({ ...form, reference: '', amount: '' }); refresh(); },
  });
  const approve = useMutation({ mutationFn: (id: string) => api(`/payroll/remittances/${id}/approve`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const cancel = useMutation({ mutationFn: (id: string) => api(`/payroll/remittances/${id}/cancel`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const result = useMutation({ mutationFn: ({ id, status }: { id: string; status: 'PAID' | 'FAILED' }) => api(`/payroll/remittances/${id}/result`, { method: 'POST', body: JSON.stringify({ status, ...(bankRef ? (status === 'PAID' ? { bankReference: bankRef } : { reason: bankRef }) : {}) }) }), onSuccess: () => { setBankRef(''); refresh(); } });
  const err = creditors.error ?? rems.error ?? liabs.error ?? create.error ?? approve.error ?? cancel.error ?? result.error;
  const openTotal = (liabs.data ?? []).reduce((a, l) => a + Number(l.open) - Number(l.scheduled ?? 0), 0);
  const needsResult = rems.data?.some((r) => ['APPROVED', 'PAID'].includes(r.status));

  return (
    <>
      <PageTitle title="Statutory & third-party remittances" crumbs={[{ label: 'Payroll liabilities', href: '/payroll' }, { label: 'Remittances' }]} action={<ExportButtons section="STATUTORY_AGEING" />} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Remittances" subtitle="Prepared by payroll, approved by a second person, paid by treasury" />
          {needsResult && <CardBody className="pb-0"><input className="input" placeholder="Bank reference (paid) or reason (failed / returned)" value={bankRef} onChange={(e) => setBankRef(e.target.value)} /></CardBody>}
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Creditor</TH><TH>Reference</TH><TH>Pay date</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {rems.data?.map((r) => (
                  <TR key={r.id}>
                    <TD className="font-medium">{r.creditor.name}</TD>
                    <TD>{r.reference}{r.bankReference && <span className="ml-1 text-xs text-dark-5">{r.bankReference}</span>}</TD>
                    <TD>{formatDate(r.payDate)}</TD>
                    <TD className="text-right">{formatAmount(r.amount, r.currency)}</TD>
                    <TD><StatusBadge status={r.status} />{r.failureReason && <div className="mt-1 max-w-[200px] whitespace-normal text-xs text-amber">{r.failureReason}</div>}</TD>
                    <TD className="space-x-1 whitespace-nowrap text-right">
                      {r.status === 'DRAFT' && <Button size="sm" disabled={approve.isPending} onClick={() => approve.mutate(r.id)}>Approve</Button>}
                      {r.status === 'APPROVED' && <><Button size="sm" variant="success" disabled={result.isPending} onClick={() => result.mutate({ id: r.id, status: 'PAID' })}>Paid</Button><Button size="sm" variant="outline" disabled={result.isPending} onClick={() => result.mutate({ id: r.id, status: 'FAILED' })}>Failed</Button></>}
                      {r.status === 'PAID' && <Button size="sm" variant="ghost" disabled={bankRef.length < 3 || result.isPending} onClick={() => result.mutate({ id: r.id, status: 'FAILED' })} title="Enter the reason first">Returned</Button>}
                      {['DRAFT', 'APPROVED'].includes(r.status) && <Button size="sm" variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate(r.id)}>Cancel</Button>}
                      {r.journalId && <Link className="text-sm text-primary" href={`/journals/${r.journalId}`}>Journal</Link>}
                    </TD>
                  </TR>
                ))}
                {!rems.isLoading && !rems.data?.length && <EmptyRow cols={6}>No remittances yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="col-span-12 space-y-6 2xl:col-span-4">
          <Card>
            <CardHeader title="New remittance" subtitle="Clears the oldest open amounts first; never more than is owed" />
            <CardBody className="space-y-3">
              <select className="input" value={form.creditorId} onChange={(e) => setForm({ ...form, creditorId: e.target.value })} aria-label="Creditor">
                <option value="">Choose a creditor…</option>
                {creditors.data?.filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <input className="input" placeholder="Payment reference (e.g. KRA PRN)" value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
              <div className="flex gap-2">
                <input type="date" className="input" value={form.payDate} onChange={(e) => setForm({ ...form, payDate: e.target.value })} aria-label="Pay date" />
                <input className="input" placeholder={openTotal ? openTotal.toFixed(2) : 'Amount'} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} aria-label="Amount (blank = all open)" />
              </div>
              <Button className="w-full" disabled={!form.creditorId || !form.reference || create.isPending} onClick={() => create.mutate()}>Prepare remittance</Button>
            </CardBody>
          </Card>
          {form.creditorId && (
            <Card>
              <CardHeader title="Open amounts" subtitle={`${formatAmount(openTotal.toFixed(2))} available to remit`} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Period</TH><TH>Due</TH><TH className="text-right">Open</TH><TH className="text-right">Late</TH></tr></THead>
                  <tbody>
                    {liabs.data?.map((l) => <TR key={l.id}><TD>{l.periodCode}<span className="ml-1 text-xs text-dark-5">{l.batch?.batchType.toLowerCase()}</span></TD><TD>{formatDate(l.dueDate)}</TD><TD className="text-right">{formatAmount(l.open, '')}</TD><TD className={`text-right ${l.daysOverdue ? 'text-red' : ''}`}>{l.daysOverdue ? `${l.daysOverdue}d` : '—'}</TD></TR>)}
                    {!liabs.isLoading && !liabs.data?.length && <EmptyRow cols={4}>Nothing owed.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
