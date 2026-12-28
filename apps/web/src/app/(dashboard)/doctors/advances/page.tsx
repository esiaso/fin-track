'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, DoctorAdvanceRow, DoctorPositions } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function DoctorAdvances() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const list = useQuery({ queryKey: ['dr-advances', companyId], enabled, queryFn: () => api<DoctorAdvanceRow[]>(`/doctors/advances?companyId=${companyId}`) });
  const pos = useQuery({ queryKey: ['dr-positions', companyId], enabled, queryFn: () => api<DoctorPositions>(`/doctors/positions?companyId=${companyId}`) });
  const [ref, setRef] = useState('');
  const refresh = () => ['dr-advances', 'dr-positions', 'dr-summary', 'dr-elig'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const act = useMutation({
    mutationFn: ({ id, path, body }: { id: string; path: string; body?: unknown }) => api(`/doctors/advances/${id}/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: () => { setRef(''); refresh(); },
  });
  const exposed = (pos.data?.doctors ?? []).filter((d) => Number(d.exposure) > 0 || Number(d.advanceLimit) > 0 || d.overpaid);
  const err = list.error ?? pos.error ?? act.error;

  const paged = usePagedRows(list.data);
  return (
    <>
      <PageTitle title="Advances & exposure" crumbs={[{ label: "Doctors' fees", href: '/doctors' }, { label: 'Advances & exposure' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <Card>
        <CardHeader title="Hospital exposure by doctor" subtitle="Paid before collection and not yet recovered. Advances recover from the doctor's fund; guarantee shortfalls become hospital cost when the period's lines close." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Doctor</TH><TH className="text-right">Limit</TH><TH className="text-right">Advances out</TH><TH className="text-right">Utilisation</TH><TH className="text-right">Guarantee top-ups out</TH><TH className="text-right">Fund balance</TH><TH className="text-right">Headroom</TH></tr></THead>
            <tbody>
              {exposed.map((d) => {
                const util = Number(d.advanceLimit) ? (Number(d.exposureAdvances) / Number(d.advanceLimit)) * 100 : 0;
                return (
                  <TR key={d.doctorId}>
                    <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/doctors/${d.doctorId}`}>{d.name}</Link><div className="text-xs">{d.code}</div></TD>
                    <TD className="text-right">{Number(d.advanceLimit) ? formatAmount(d.advanceLimit, '') : '—'}</TD>
                    <TD className="text-right">{formatAmount(d.exposureAdvances, '')}</TD>
                    <TD className="text-right">
                      {Number(d.advanceLimit) ? (
                        <div className="ml-auto flex w-28 items-center gap-2">
                          <div className="h-1.5 flex-1 rounded-full bg-gray-2 dark:bg-white/10"><div className={`h-1.5 rounded-full ${util > 80 ? 'bg-red' : 'bg-primary'}`} style={{ width: `${Math.min(100, util)}%` }} /></div>
                          <span className="text-xs">{util.toFixed(0)}%</span>
                        </div>
                      ) : '—'}
                    </TD>
                    <TD className="text-right">{Number(d.exposureGuarantee) ? formatAmount(d.exposureGuarantee, '') : '—'}</TD>
                    <TD className={`text-right ${d.overpaid ? 'font-semibold text-red' : ''}`}>{formatAmount(d.payable, '')}{d.overpaid && <StatusBadge className="ml-2" status="OVERPAID" label="Overpaid" />}</TD>
                    <TD className="text-right">{formatAmount(d.eligibleAdvance, '')}</TD>
                  </TR>
                );
              })}
              {!pos.isLoading && !exposed.length && <EmptyRow cols={7}>No advances, limits or guarantee top-ups.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Advances and top-ups" subtitle="Request on the doctor's page; a checker approves; treasury records the payment" />
        <CardBody className="pb-0"><input className="input" placeholder="Bank / M-PESA reference (needed to record a payment)" value={ref} onChange={(e) => setRef(e.target.value)} /></CardBody>
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Doctor</TH><TH>Kind</TH><TH className="text-right">Gross</TH><TH className="text-right">WHT</TH><TH className="text-right">Recovered</TH><TH>Status</TH><TH>Reason</TH><TH /></tr></THead>
            <tbody>
              {paged.rows.map((a) => (
                <TR key={a.id}>
                  <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/doctors/${a.doctorId}`}>{a.doctor.name}</Link><div className="text-xs">{formatDate(a.paidAt ?? a.createdAt)}</div></TD>
                  <TD><StatusBadge status={a.kind} label={a.kind === 'ADVANCE' ? 'Advance' : `Guarantee ${a.periodCode}`} /></TD>
                  <TD className="text-right">{formatAmount(a.amount, '')}</TD>
                  <TD className="text-right">{Number(a.withholding) ? formatAmount(a.withholding, '') : '—'}</TD>
                  <TD className="text-right">{a.kind === 'GUARANTEE' ? formatAmount(a.recovered, '') : a.allocations.length ? `${a.allocations.length} line(s)` : '—'}</TD>
                  <TD><StatusBadge status={a.status} /></TD>
                  <TD className="max-w-[220px] whitespace-normal text-xs">{a.reason}</TD>
                  <TD className="space-x-1 whitespace-nowrap text-right">
                    {a.kind === 'ADVANCE' && a.status === 'DRAFT' && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ id: a.id, path: 'approve' })}>Approve</Button>}
                    {a.kind === 'ADVANCE' && a.status === 'APPROVED' && <Button size="sm" variant="success" disabled={!ref || act.isPending} title="Enter the bank reference first" onClick={() => act.mutate({ id: a.id, path: 'pay', body: { reference: ref } })}>Paid</Button>}
                    {a.kind === 'ADVANCE' && ['DRAFT', 'APPROVED'].includes(a.status) && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ id: a.id, path: 'cancel', body: { reason: 'Withdrawn' } })}>Cancel</Button>}
                    {a.journalId && <Link className="text-sm text-primary" href={`/journals/${a.journalId}`}>Journal</Link>}
                  </TD>
                </TR>
              ))}
              {!list.isLoading && !list.data?.length && <EmptyRow cols={8}>No advances yet.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['advance', 'advances']} />
        </div>
      </Card>
    </>
  );
}
