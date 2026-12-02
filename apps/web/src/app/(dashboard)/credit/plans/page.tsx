'use client';

import Link from 'next/link';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, Payer, PaymentPlan } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

type Row = { dueDate: string; amount: string };

/** Payment plans: proposed by one person, approved by another within their limit; dunning pauses while a plan is active. */
function Plans() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const params = useSearchParams();
  const [note, setNote] = useState('');
  const [party, setParty] = useState<'PAYER' | 'PATIENT'>('PAYER');
  const [payerId, setPayerId] = useState(params.get('payerId') ?? '');
  const [patientRef, setPatientRef] = useState('');
  const [planNote, setPlanNote] = useState('');
  const [rows, setRows] = useState<Row[]>([{ dueDate: '', amount: '' }]);
  const plans = useQuery({ queryKey: ['credit-plans', companyId], enabled: !!companyId, queryFn: () => api<PaymentPlan[]>(`/credit/plans?companyId=${companyId}`) });
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled: !!companyId, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['credit-plans'] }); qc.invalidateQueries({ queryKey: ['credit-account'] }); };
  const propose = useMutation({
    mutationFn: () => api('/credit/plans', { method: 'POST', body: JSON.stringify({ companyId, party, payerId: party === 'PAYER' ? payerId : undefined, patientRef: party === 'PATIENT' ? patientRef : undefined, note: planNote || undefined, instalments: rows }) }),
    onSuccess: () => { setRows([{ dueDate: '', amount: '' }]); setPlanNote(''); refresh(); },
  });
  const act = useMutation({ mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' | 'cancel' }) => api(`/credit/plans/${id}/${action}`, { method: 'POST', body: JSON.stringify(action === 'cancel' ? { reason: note } : note ? { note } : {}) }), onSuccess: () => { setNote(''); refresh(); } });
  const total = rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
  const err = plans.error ?? payers.error ?? propose.error ?? act.error;
  const debtor = (p: PaymentPlan) => (p.payer ? `${p.payer.code} ${p.payer.name}` : `Patient ${p.patientRef}`);

  return (
    <>
      <PageTitle title="Payment plans" crumbs={[{ label: 'Credit control' }, { label: 'Payment plans' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 xl:col-span-8">
          <Card>
            <CardHeader title="Plans" subtitle="Kept or broken is worked out from cash allocated to the debtor after approval" />
            <CardBody className="pb-0"><input className="input" placeholder="Note (needed to reject or cancel)" value={note} onChange={(e) => setNote(e.target.value)} /></CardBody>
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Plan</TH><TH>Debtor</TH><TH className="text-right">Total</TH><TH className="text-right">Collected</TH><TH>Next due</TH><TH>Status</TH><TH /></tr></THead>
                <tbody>
                  {plans.data?.map((p) => (
                    <TR key={p.id}>
                      <TD>{p.planNo}<div className="text-xs text-dark-5">{p.instalments.length} instalment{p.instalments.length === 1 ? '' : 's'} · {p.proposedByName}</div></TD>
                      <TD>{p.payerId ? <Link className="text-primary" href={`/credit/accounts/${p.payerId}`}>{debtor(p)}</Link> : debtor(p)}</TD>
                      <TD className="text-right">{formatAmount(p.total, p.currency)}</TD>
                      <TD className="text-right">{formatAmount(p.collected, p.currency)}{Number(p.shortBy) > 0 && <div className="text-xs text-red">Short {formatAmount(p.shortBy, p.currency)}</div>}</TD>
                      <TD>{p.nextDue ? <>{formatDate(p.nextDue.dueDate)}<div className="text-xs text-dark-5">{formatAmount(p.nextDue.amount, p.currency)}</div></> : '—'}</TD>
                      <TD><StatusBadge status={p.status} />{p.decisionNote && <div className="max-w-[160px] truncate text-xs text-dark-5" title={p.decisionNote}>{p.decisionNote}</div>}</TD>
                      <TD className="space-x-1 whitespace-nowrap text-right">
                        {p.status === 'DRAFT' && <>
                          <Button size="sm" variant="success" disabled={act.isPending} onClick={() => act.mutate({ id: p.id, action: 'approve' })}>Approve</Button>
                          <Button size="sm" variant="outline" disabled={act.isPending || note.length < 3} onClick={() => act.mutate({ id: p.id, action: 'reject' })}>Reject</Button>
                        </>}
                        {(p.status === 'DRAFT' || p.status === 'ACTIVE') && <Button size="sm" variant="ghost" disabled={act.isPending || note.length < 3} onClick={() => act.mutate({ id: p.id, action: 'cancel' })}>Cancel</Button>}
                      </TD>
                    </TR>
                  ))}
                  {!plans.isLoading && !plans.data?.length && <EmptyRow cols={7}>No payment plans yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
        <div className="col-span-12 xl:col-span-4">
          <Card>
            <CardHeader title="Propose a plan" subtitle="The total cannot be more than the debtor's open balance" />
            <CardBody className="space-y-3">
              <select className="input" value={party} onChange={(e) => setParty(e.target.value as 'PAYER' | 'PATIENT')} aria-label="Debtor type"><option value="PAYER">Payer</option><option value="PATIENT">Patient</option></select>
              {party === 'PAYER'
                ? <select className="input" value={payerId} onChange={(e) => setPayerId(e.target.value)} aria-label="Payer"><option value="">Choose a payer</option>{payers.data?.map((p) => <option key={p.id} value={p.id}>{p.code} {p.name}</option>)}</select>
                : <input className="input" placeholder="Patient reference" value={patientRef} onChange={(e) => setPatientRef(e.target.value)} />}
              {rows.map((r, i) => (
                <div key={i} className="flex gap-2">
                  <input type="date" className="input" aria-label={`Instalment ${i + 1} date`} value={r.dueDate} onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, dueDate: e.target.value } : x)))} />
                  <input className="input" inputMode="decimal" placeholder="Amount" value={r.amount} onChange={(e) => setRows(rows.map((x, n) => (n === i ? { ...x, amount: e.target.value } : x)))} />
                  {rows.length > 1 && <Button size="sm" variant="ghost" onClick={() => setRows(rows.filter((_, n) => n !== i))} aria-label="Remove">×</Button>}
                </div>
              ))}
              <div className="flex items-center justify-between text-sm">
                <Button size="sm" variant="outline" disabled={rows.length >= 36} onClick={() => setRows([...rows, { dueDate: '', amount: '' }])}>Add instalment</Button>
                <span>Total {formatAmount(total)}</span>
              </div>
              <textarea className="input" placeholder="Note (optional)" value={planNote} onChange={(e) => setPlanNote(e.target.value)} />
              <Button disabled={propose.isPending || (party === 'PAYER' ? !payerId : !patientRef) || rows.some((r) => !r.dueDate || !r.amount)} onClick={() => propose.mutate()}>Propose plan</Button>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}

export default function PaymentPlansPage() {
  return <Suspense><Plans /></Suspense>;
}
