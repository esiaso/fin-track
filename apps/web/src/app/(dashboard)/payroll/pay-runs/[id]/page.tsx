'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, PaymentInstruction, PayRunDetail } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ReleaseSignatures } from '@/components/treasury/release-signatures';
import { RunTransfers } from '@/components/banking/run-transfers';
import { formatAmount, formatDate } from '@/lib/utils';

/** Build the bank / M-PESA upload file in the browser; it is never stored by the web app. */
function downloadCsv(runNo: string, rows: PaymentInstruction[]) {
  const head = 'reference,employee_ref,method,account,bank_code,amount,currency';
  const body = rows.map((r) => [r.reference, r.employeeRef, r.method, r.account, r.bankCode ?? '', r.amount, r.currency].join(','));
  const url = URL.createObjectURL(new Blob([[head, ...body].join('\n')], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${runNo}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export default function PayRunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['pr-run', id], queryFn: () => api<PayRunDetail>(`/payroll/pay-runs/${id}`) });
  const r = q.data;
  const [fileRef, setFileRef] = useState('');
  const [outcome, setOutcome] = useState<Record<string, { status: 'PAID' | 'FAILED'; reason?: string }>>({});
  const [file, setFile] = useState<PaymentInstruction[] | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ['pr-run', id] }); qc.invalidateQueries({ queryKey: ['pr-runs'] }); qc.invalidateQueries({ queryKey: ['pr-open-net'] }); };
  const act = (path: string) => api(`/payroll/pay-runs/${id}/${path}`, { method: 'POST', body: '{}' });
  const approve = useMutation({ mutationFn: () => act('approve'), onSuccess: refresh });
  const cancel = useMutation({ mutationFn: () => act('cancel'), onSuccess: refresh });
  const release = useMutation({ mutationFn: () => api<{ instructions: PaymentInstruction[] }>(`/payroll/pay-runs/${id}/release`, { method: 'POST', body: '{}' }), onSuccess: (x) => { setFile(x.instructions); refresh(); } });
  const reissue = useMutation({ mutationFn: () => api<PaymentInstruction[]>(`/payroll/pay-runs/${id}/payment-file`), onSuccess: setFile });
  const results = useMutation({
    mutationFn: () => api(`/payroll/pay-runs/${id}/results`, { method: 'POST', body: JSON.stringify({ fileRef, results: Object.entries(outcome).map(([itemId, o]) => ({ itemId, ...o })) }) }),
    onSuccess: () => { setOutcome({}); setFileRef(''); refresh(); },
  });
  const err = q.error ?? approve.error ?? cancel.error ?? release.error ?? reissue.error ?? results.error;
  const canRecord = r && ['EXECUTING', 'COMPLETED'].includes(r.status);
  const total = (r?.items ?? []).reduce((a, i) => a + Number(i.amount), 0);
  const paid = (r?.items ?? []).filter((i) => i.status === 'PAID').reduce((a, i) => a + Number(i.amount), 0);

  return (
    <>
      <PageTitle title={r ? `Pay run ${r.runNo}` : 'Pay run'} crumbs={[{ label: 'Salary pay runs', href: '/payroll/pay-runs' }, { label: r?.runNo ?? '…' }]} action={r ? <StatusBadge status={r.status} /> : null} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {r && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 2xl:col-span-8">
            <Card>
              <CardHeader title="Payments" subtitle={canRecord ? 'Mark each result from the bank or M-PESA file, then record the file' : 'Net pay per employee on this run'} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Employee</TH><TH>Period</TH><TH>Destination</TH><TH className="text-right">Amount</TH><TH>Status</TH>{canRecord && <TH>Result</TH>}</tr></THead>
                  <tbody>
                    {r.items.map((i) => (
                      <TR key={i.id}>
                        <TD className="font-medium">{i.line.employeeRef}</TD>
                        <TD>{i.line.batch.periodCode}</TD>
                        <TD className="text-xs">{i.payee ?? '—'}</TD>
                        <TD className="text-right">{formatAmount(i.amount, '')}</TD>
                        <TD>
                          <StatusBadge status={i.status} label={i.returnJournalId ? 'Returned' : undefined} />
                          {i.failureReason && <div className="mt-1 max-w-[200px] whitespace-normal text-xs text-amber">{i.failureReason}</div>}
                        </TD>
                        {canRecord && (
                          <TD>
                            {i.status !== 'CANCELLED' && (i.status === 'PENDING' || i.status === 'PAID') && (
                              <div className="flex items-center gap-1">
                                <select className="input h-8 w-28 py-0" value={outcome[i.id]?.status ?? ''} onChange={(e) => {
                                  const v = e.target.value as 'PAID' | 'FAILED' | '';
                                  const next = { ...outcome };
                                  if (v) next[i.id] = { status: v, reason: outcome[i.id]?.reason }; else delete next[i.id];
                                  setOutcome(next);
                                }} aria-label={`Result for ${i.line.employeeRef}`}>
                                  <option value="">—</option>
                                  {i.status === 'PENDING' && <option value="PAID">Paid</option>}
                                  <option value="FAILED">{i.status === 'PAID' ? 'Returned' : 'Failed'}</option>
                                </select>
                                {outcome[i.id]?.status === 'FAILED' && <input className="input h-8 w-36 py-0" placeholder="Reason" value={outcome[i.id]?.reason ?? ''} onChange={(e) => setOutcome({ ...outcome, [i.id]: { status: 'FAILED', reason: e.target.value } })} />}
                              </div>
                            )}
                          </TD>
                        )}
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
              {canRecord && Object.keys(outcome).length > 0 && (
                <CardBody className="flex flex-wrap gap-2 border-t border-stroke dark:border-stroke-dark">
                  <input className="input flex-1" placeholder="Result file reference (e.g. bank batch id)" value={fileRef} onChange={(e) => setFileRef(e.target.value)} />
                  <Button disabled={!fileRef || results.isPending} onClick={() => results.mutate()}>Record {Object.keys(outcome).length} result(s)</Button>
                </CardBody>
              )}
            </Card>
            <RunTransfers runType="PAYROLL" runId={id} status={r.status} onChange={refresh} />
            {file && (
              <Card>
                <CardHeader title="Payment file" subtitle="Decrypted for you only; the release is recorded in the audit trail" action={<Button size="sm" onClick={() => downloadCsv(r.runNo, file)}>Download CSV</Button>} />
                <div className="mt-4">
                  <Table>
                    <THead><tr><TH>Reference</TH><TH>Account</TH><TH className="text-right">Amount</TH></tr></THead>
                    <tbody>{file.map((f) => <TR key={f.itemId}><TD>{f.reference}</TD><TD className="font-mono text-xs">{f.account}</TD><TD className="text-right">{formatAmount(f.amount, f.currency)}</TD></TR>)}</tbody>
                  </Table>
                </div>
              </Card>
            )}
          </div>
          <div className="col-span-12 grid gap-6 md:grid-cols-2 2xl:col-span-4 2xl:block 2xl:space-y-6">
            <Card>
              <CardHeader title={r.method === 'MPESA' ? 'M-PESA payout' : 'Bank transfer'} />
              <CardBody>
                <dl className="space-y-3 text-sm">
                  <div className="flex justify-between"><dt>Total</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(total.toFixed(2), r.currency)}</dd></div>
                  <div className="flex justify-between"><dt>Paid</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(paid.toFixed(2), r.currency)}</dd></div>
                  <div className="flex justify-between border-t border-stroke pt-3 dark:border-stroke-dark"><dt>Pay date</dt><dd className="text-dark dark:text-white">{formatDate(r.payDate)}</dd></div>
                  <div className="flex justify-between"><dt>Paid from</dt><dd className="text-dark dark:text-white">{r.bankMappingKey}</dd></div>
                </dl>
                <div className="mt-5 flex flex-wrap gap-2">
                  {r.status === 'DRAFT' && <Button disabled={approve.isPending} onClick={() => approve.mutate()} title="A different person from the preparer">Approve</Button>}
                  {r.status === 'APPROVED' && <Button disabled={release.isPending} onClick={() => release.mutate()} title="Treasury (payroll:pay-execute)">Sign release to {r.method === 'MPESA' ? 'M-PESA' : 'bank'}</Button>}
                  {r.status === 'EXECUTING' && !file && <Button variant="outline" disabled={reissue.isPending} onClick={() => reissue.mutate()}>Get payment file</Button>}
                  {['DRAFT', 'APPROVED'].includes(r.status) && <Button variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel run</Button>}
                </div>
                {r.status !== 'DRAFT' && r.status !== 'CANCELLED' && <div className="mt-4"><ReleaseSignatures docType="PAYROLL_PAY_RUN" docId={r.id} status={r.status} currency={r.currency} /></div>}
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Result files" subtitle="Each file posts one journal; a repeated file is ignored" />
              <CardBody className="space-y-2 text-sm">
                {r.results.map((f) => (
                  <div key={f.id} className="flex items-center justify-between gap-2">
                    <span><span className="font-medium text-dark dark:text-white">{f.fileRef}</span> <span className="text-xs">{f.paid} paid · {f.failed} failed</span></span>
                    {f.journalId ? <Link className="text-primary" href={`/journals/${f.journalId}`}>Journal</Link> : <span className="text-xs">no posting</span>}
                  </div>
                ))}
                {!r.results.length && <p>None yet.</p>}
              </CardBody>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
