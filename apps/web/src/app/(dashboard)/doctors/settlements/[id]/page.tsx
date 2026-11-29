'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, DoctorRunDetail } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function DoctorRunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['dr-run', id], queryFn: () => api<DoctorRunDetail>(`/doctors/settlement-runs/${id}`) });
  const r = q.data;
  const [outcome, setOutcome] = useState<Record<string, { status: 'PAID' | 'FAILED'; reference?: string; reason?: string }>>({});
  const refresh = () => ['dr-run', 'dr-runs', 'dr-summary', 'dr-positions'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const approve = useMutation({ mutationFn: () => api(`/doctors/settlement-runs/${id}/approve`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const cancel = useMutation({ mutationFn: () => api(`/doctors/settlement-runs/${id}/cancel`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const results = useMutation({
    mutationFn: () => api(`/doctors/settlement-runs/${id}/results`, { method: 'POST', body: JSON.stringify({ results: Object.entries(outcome).map(([doctorId, o]) => ({ doctorId, ...o })) }) }),
    onSuccess: () => { setOutcome({}); refresh(); },
  });
  const canRecord = r && ['APPROVED', 'COMPLETED'].includes(r.status);
  const err = q.error ?? approve.error ?? cancel.error ?? results.error;
  const set = (doctorId: string, v: Partial<{ status: 'PAID' | 'FAILED'; reference: string; reason: string }>) => {
    const next = { ...outcome };
    if (v.status === undefined && !('reference' in v) && !('reason' in v)) delete next[doctorId];
    else next[doctorId] = { ...(next[doctorId] ?? { status: 'PAID' }), ...v } as (typeof next)[string];
    setOutcome(next);
  };

  return (
    <>
      <PageTitle title={r ? `Settlement ${r.runNo}` : 'Settlement run'} crumbs={[{ label: 'Settlement runs', href: '/doctors/settlements' }, { label: r?.runNo ?? '…' }]} action={r ? <StatusBadge status={r.status} /> : null} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {r && (
        <div className="grid grid-cols-12 gap-4 2xl:gap-7">
          <Card className="col-span-12 2xl:col-span-8">
            <CardHeader title="Doctors" subtitle={r.status === 'DRAFT' ? 'Figures refresh to the current fund balances when approved' : canRecord ? 'Mark each bank result, then record them' : undefined} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Doctor</TH><TH className="text-right">Fund balance</TH><TH className="text-right">Top-up</TH><TH className="text-right">Gross</TH><TH className="text-right">WHT</TH><TH className="text-right">Net</TH><TH>Status</TH>{canRecord && <TH>Result</TH>}</tr></THead>
                <tbody>
                  {r.lines.map((l) => (
                    <TR key={l.id}>
                      <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/doctors/${l.doctorId}`}>{l.doctor?.name}</Link><div className="text-xs">{l.doctor?.payeeMethod === 'MPESA' ? 'M-PESA' : 'Bank'} {l.doctor?.payeeLast4 ? `••••${l.doctor.payeeLast4}` : ''}</div></TD>
                      <TD className="text-right">{formatAmount(l.balance, '')}</TD>
                      <TD className="text-right">{Number(l.topUp) ? <>{formatAmount(l.topUp, '')}<div className="text-xs">{l.guaranteeUnits} unit(s) · {formatAmount(l.topUpRecoverable, '')} recoverable</div></> : '—'}</TD>
                      <TD className="text-right">{formatAmount(l.gross, '')}</TD>
                      <TD className="text-right">{formatAmount(l.withholding, '')}</TD>
                      <TD className="text-right font-semibold">{formatAmount(l.net, '')}</TD>
                      <TD><StatusBadge status={l.status} />{l.failureReason && <div className="mt-1 max-w-[180px] whitespace-normal text-xs text-amber">{l.failureReason}</div>}{l.journalId && <Link className="ml-2 text-xs text-primary" href={`/journals/${l.journalId}`}>Journal</Link>}</TD>
                      {canRecord && (
                        <TD>
                          {(l.status === 'PENDING' || l.status === 'PAID') && (
                            <div className="flex items-center gap-1">
                              <select className="input h-8 w-28 py-0" value={outcome[l.doctorId]?.status ?? ''} onChange={(e) => (e.target.value ? set(l.doctorId, { status: e.target.value as 'PAID' | 'FAILED' }) : set(l.doctorId, {}))} aria-label={`Result for ${l.doctor?.name}`}>
                                <option value="">—</option>
                                {l.status === 'PENDING' && <option value="PAID">Paid</option>}
                                <option value="FAILED">{l.status === 'PAID' ? 'Returned' : 'Failed'}</option>
                              </select>
                              {outcome[l.doctorId] && <input className="input h-8 w-32 py-0" placeholder={outcome[l.doctorId].status === 'PAID' ? 'Bank ref' : 'Reason'} onChange={(e) => set(l.doctorId, outcome[l.doctorId].status === 'PAID' ? { reference: e.target.value } : { reason: e.target.value })} />}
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
              <CardBody className="flex justify-end border-t border-stroke dark:border-stroke-dark">
                <Button disabled={results.isPending} onClick={() => results.mutate()}>Record {Object.keys(outcome).length} result(s)</Button>
              </CardBody>
            )}
          </Card>
          <Card className="col-span-12 2xl:col-span-4">
            <CardHeader title="Run totals" />
            <CardBody>
              <dl className="space-y-3 text-sm">
                <div className="flex justify-between"><dt>Gross</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(r.totals.gross)}</dd></div>
                <div className="flex justify-between"><dt>Of which guarantee top-ups</dt><dd className="text-dark dark:text-white">{formatAmount(r.totals.topUps)}</dd></div>
                <div className="flex justify-between"><dt>Withholding tax</dt><dd className="text-dark dark:text-white">{formatAmount(r.totals.withholding)}</dd></div>
                <div className="flex justify-between border-t border-stroke pt-3 font-semibold dark:border-stroke-dark"><dt>Net to pay</dt><dd className="text-dark dark:text-white">{formatAmount(r.totals.net)}</dd></div>
                <div className="flex justify-between"><dt>Guarantee period</dt><dd className="text-dark dark:text-white">{r.periodCode}</dd></div>
                <div className="flex justify-between"><dt>Pay date</dt><dd className="text-dark dark:text-white">{formatDate(r.payDate)}</dd></div>
              </dl>
              <div className="mt-5 flex flex-wrap gap-2">
                {r.status === 'DRAFT' && <Button disabled={approve.isPending} onClick={() => approve.mutate()} title="A different person from the preparer; posts guarantee top-ups">Approve</Button>}
                {r.status === 'DRAFT' && <Button variant="ghost" disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel run</Button>}
              </div>
            </CardBody>
          </Card>
        </div>
      )}
    </>
  );
}
