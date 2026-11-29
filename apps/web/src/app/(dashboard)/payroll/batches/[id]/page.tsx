'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, PayrollBatchDetail, PayRunDetail } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const KIND_LABEL: Record<string, string> = { EARNING: 'Earnings', REIMBURSEMENT: 'Reimbursements', ADVANCE: 'Advances paid', EMPLOYER_CONTRIBUTION: 'Employer contributions', DEDUCTION: 'Deductions', RECOVERY: 'Recoveries' };
const KIND_ORDER = Object.keys(KIND_LABEL);

export default function PayrollBatchPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const router = useRouter();
  const [reason, setReason] = useState('');
  const q = useQuery({ queryKey: ['pr-batch', id], queryFn: () => api<PayrollBatchDetail>(`/payroll/batches/${id}`) });
  const b = q.data;
  const refresh = () => { qc.invalidateQueries({ queryKey: ['pr-batch', id] }); qc.invalidateQueries({ queryKey: ['pr-batches'] }); qc.invalidateQueries({ queryKey: ['pr-summary'] }); };
  const approve = useMutation({ mutationFn: () => api(`/payroll/batches/${id}/approve`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const reject = useMutation({ mutationFn: () => api(`/payroll/batches/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason }) }), onSuccess: refresh });
  const run = useMutation({
    mutationFn: (method: 'BANK_TRANSFER' | 'MPESA') => api<PayRunDetail>('/payroll/pay-runs', { method: 'POST', body: JSON.stringify({ companyId: b?.companyId, payDate: new Date().toISOString().slice(0, 10), method, batchIds: [id] }) }),
    onSuccess: (r) => router.push(`/payroll/pay-runs/${r.id}`),
  });
  const err = q.error ?? approve.error ?? reject.error ?? run.error;
  const live = b && ['POSTED', 'PARTIALLY_SETTLED'].includes(b.status);
  const openBy = (m: string) => (b?.lines ?? []).filter((l) => l.method === m && ['UNPAID', 'PARTIALLY_PAID'].includes(l.status)).length;

  // Component totals collapsed across departments for the summary.
  const totals = new Map<string, { kind: string; name: string; creditor: string | null; amount: number }>();
  for (const c of b?.components ?? []) {
    const t = totals.get(c.code) ?? { kind: c.kind, name: c.name, creditor: c.creditorCode, amount: 0 };
    t.amount += Number(c.amount);
    totals.set(c.code, t);
  }
  const rows = [...totals].sort((x, y) => KIND_ORDER.indexOf(x[1].kind) - KIND_ORDER.indexOf(y[1].kind));

  return (
    <>
      <PageTitle title={b ? `Payroll ${b.batchRef}` : 'Payroll batch'} crumbs={[{ label: 'Payroll batches', href: '/payroll/batches' }, { label: b?.batchRef ?? '…' }]} action={b ? <StatusBadge status={b.status} label={b.status === 'VALIDATED' ? 'Awaiting approval' : undefined} /> : null} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {b && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 2xl:col-span-8">
            <Card>
              <CardHeader title="Components" subtitle="Totals posted to the ledger (departments are kept on the journal lines)" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Component</TH><TH>Type</TH><TH>Owed to</TH><TH className="text-right">Amount</TH></tr></THead>
                  <tbody>
                    {rows.map(([code, t]) => (
                      <TR key={code}><TD><span className="font-medium text-dark dark:text-white">{t.name}</span><span className="ml-1 text-xs text-dark-5">{code}</span></TD><TD>{KIND_LABEL[t.kind]}</TD><TD>{t.creditor ?? '—'}</TD><TD className="text-right">{formatAmount(t.amount.toFixed(2), b.currency)}</TD></TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Liabilities created" subtitle="One per creditor; statutory amounts fall due on the 9th of the following month" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Creditor</TH><TH className="text-right">Employee</TH><TH className="text-right">Employer</TH><TH className="text-right">Total</TH><TH className="text-right">Open</TH><TH>Due</TH></tr></THead>
                  <tbody>
                    {b.liabilities.map((l) => (
                      <TR key={l.id}><TD className="font-medium">{l.creditor.name}</TD><TD className="text-right">{formatAmount(l.employeeAmount, '')}</TD><TD className="text-right">{formatAmount(l.employerAmount, '')}</TD><TD className="text-right">{formatAmount(l.amount, '')}</TD><TD className="text-right font-medium">{formatAmount(l.open, '')}</TD><TD>{formatDate(l.dueDate)}</TD></TR>
                    ))}
                    {!b.liabilities.length && <EmptyRow cols={6}>{b.status === 'VALIDATED' ? 'Created when the batch is approved.' : 'None.'}</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Net pay by employee" subtitle="Pseudonymous PeopleTrack references; payment details are encrypted and masked" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Employee</TH><TH>Department</TH><TH>Paid by</TH><TH className="text-right">Net pay</TH><TH className="text-right">Paid</TH><TH>Status</TH></tr></THead>
                  <tbody>
                    {b.lines.map((l) => (
                      <TR key={l.id}>
                        <TD className="font-medium">{l.employeeRef}</TD><TD>{l.department ?? '—'}</TD>
                        <TD>{l.method === 'MPESA' ? 'M-PESA' : 'Bank'} <span className="text-xs text-dark-5">{l.payee}</span></TD>
                        <TD className="text-right">{formatAmount(l.netPay, '')}</TD><TD className="text-right">{formatAmount(l.paidAmount, '')}</TD><TD><StatusBadge status={l.status} /></TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
          <div className="col-span-12 grid gap-6 md:grid-cols-2 2xl:col-span-4 2xl:block 2xl:space-y-6">
            <Card>
              <CardHeader title={`${b.periodCode} · ${b.batchType.toLowerCase()}`} subtitle={b.adjustsBatchRef ? `Adjusts ${b.adjustsBatchRef}` : undefined} />
              <CardBody>
                <dl className="space-y-3 text-sm">
                  {[['Gross pay', b.grossTotal], ['Employee deductions', b.deductionsTotal], ['Net pay', b.netTotal], ['Employer contributions', b.employerTotal]].map(([k, v]) => <div key={k} className="flex justify-between"><dt>{k}</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(v, b.currency)}</dd></div>)}
                  <div className="flex justify-between border-t border-stroke pt-3 dark:border-stroke-dark"><dt>Employees</dt><dd className="text-dark dark:text-white">{b.employeeCount}</dd></div>
                  <div className="flex justify-between"><dt>Pay date</dt><dd className="text-dark dark:text-white">{formatDate(b.payDate)}</dd></div>
                  <div className="flex justify-between"><dt>Approved in PeopleTrack by</dt><dd className="text-dark dark:text-white">{b.approvedUpstreamBy ?? '—'}</dd></div>
                  <div className="flex justify-between gap-3"><dt>Content hash</dt><dd className="truncate font-mono text-xs" title={b.contentHash}>{b.contentHash.slice(0, 16)}…</dd></div>
                  {b.journalId && <div className="flex justify-between"><dt>Posting</dt><dd><Link className="text-primary" href={`/journals/${b.journalId}`}>View journal</Link></dd></div>}
                </dl>
              </CardBody>
            </Card>
            {b.status === 'VALIDATED' && (
              <Card>
                <CardHeader title="Finance approval" subtitle="Posts expense and liabilities once; needs payroll:approve" />
                <CardBody className="space-y-3">
                  <Button className="w-full" disabled={approve.isPending} onClick={() => approve.mutate()}>Approve and post</Button>
                  <input className="input" placeholder="Reason, to reject back to PeopleTrack" value={reason} onChange={(e) => setReason(e.target.value)} />
                  <Button className="w-full" variant="outline" disabled={reason.length < 3 || reject.isPending} onClick={() => reject.mutate()}>Reject</Button>
                </CardBody>
              </Card>
            )}
            {live && (
              <Card>
                <CardHeader title="Pay net salaries" subtitle="Creates a draft pay run for everything still owed" />
                <CardBody className="flex flex-wrap gap-2">
                  <Button disabled={!openBy('BANK_TRANSFER') || run.isPending} onClick={() => run.mutate('BANK_TRANSFER')}>Bank run ({openBy('BANK_TRANSFER')})</Button>
                  <Button variant="outline" disabled={!openBy('MPESA') || run.isPending} onClick={() => run.mutate('MPESA')}>M-PESA run ({openBy('MPESA')})</Button>
                </CardBody>
              </Card>
            )}
            <Card>
              <CardHeader title="Versions" />
              <CardBody className="space-y-2 text-sm">
                {b.versions.map((v) => (
                  <div key={v.id} className="flex items-center justify-between">
                    {v.id === b.id ? <span className="font-medium text-dark dark:text-white">v{v.sourceVersion} (this)</span> : <Link className="text-primary" href={`/payroll/batches/${v.id}`}>v{v.sourceVersion}</Link>}
                    <StatusBadge status={v.status} />
                  </div>
                ))}
              </CardBody>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
