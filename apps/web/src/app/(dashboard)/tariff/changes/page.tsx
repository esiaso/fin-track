'use client';

import Link from 'next/link';
import { kenyaToday } from '@fintrack/shared';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, TariffChangeList } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { CHANGE_STATUS_LABEL, CLINITRACK_ANSWER_LABEL } from '@/components/tariff/labels';
import { formatDate } from '@/lib/utils';

const today = () => kenyaToday();

export default function TariffChangesPage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const [status, setStatus] = useState('');
  const q = useQuery({ queryKey: ['tariff-changes', companyId, status], enabled: !!companyId, queryFn: () => api<TariffChangeList>(`/tariff/changes?companyId=${companyId}${status ? `&status=${status}` : ''}`) });
  const [f, setF] = useState({ title: '', reason: '', effectiveFrom: today() });
  const create = useMutation({
    mutationFn: () => api<{ id: string }>('/tariff/changes', { method: 'POST', body: JSON.stringify({ companyId, ...f }) }),
    onSuccess: (r) => router.push(`/tariff/changes/${r.id}`),
  });
  const d = q.data;
  const mine = d?.requests.filter((r) => r.awaitingMe).length ?? 0;
  return (
    <>
      <PageTitle title="Price change requests" crumbs={[{ label: 'Tariff', href: '/tariff' }, { label: 'Price changes' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <CardHeader title="Requests" subtitle={d?.canApprove ? `${mine} waiting for your decision as a Tariff Committee member.` : 'Prices take effect on their date once the Tariff Committee has approved them, and are then sent to CliniTrack.'} />
        <div className="mt-4">
          <select className="input max-w-xs" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All</option>
            {Object.entries(CHANGE_STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Request</TH><TH>Starts</TH><TH>Prices</TH><TH>Committee</TH><TH>Requested by</TH><TH>Status</TH></tr></THead>
            <tbody>
              {d?.requests.map((r) => (
                <TR key={r.id} data-testid={`change-${r.requestNo}`}>
                  <TD className="font-medium text-dark dark:text-white"><Link href={`/tariff/changes/${r.id}`} className="hover:text-primary">{r.requestNo}</Link><div className="text-xs font-normal text-dark-5">{r.title}</div></TD>
                  <TD className="whitespace-nowrap">{formatDate(r.appliedFrom ?? r.effectiveFrom)}</TD>
                  <TD>{r.lines}</TD>
                  <TD>{r.approvalsRequired ? `${r.approvals} of ${r.approvalsRequired}` : '—'}{r.awaitingMe ? <div className="text-xs font-medium text-primary">Your decision</div> : null}</TD>
                  <TD>{r.requestedBy}<div className="text-xs text-dark-5">{formatDate(r.createdAt)}</div></TD>
                  <TD><StatusBadge status={r.status} label={CHANGE_STATUS_LABEL[r.status]} />{r.clinitrackStatus && CLINITRACK_ANSWER_LABEL[r.clinitrackStatus] ? <div className={`mt-1 text-xs ${r.clinitrackStatus === 'REFUSED' ? 'text-red' : 'text-dark-5'}`}>{CLINITRACK_ANSWER_LABEL[r.clinitrackStatus]}</div> : null}</TD>
                </TR>
              ))}
              {!d?.requests.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'No price change requests.'}</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
      {d?.canManage ? (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title="New price change request" subtitle="Add the services, proposed prices and their direct costs on the next page, then send it to the Tariff Committee." />
          <CardBody className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
            {create.error ? <div className="sm:col-span-2 xl:col-span-4"><ErrorNotice error={create.error} /></div> : null}
            <div><label className="label" htmlFor="ct">Title</label><input id="ct" className="input" placeholder="e.g. Laboratory prices 2027" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} /></div>
            <div className="xl:col-span-2"><label className="label" htmlFor="cr">Reason</label><input id="cr" className="input" placeholder="Why the prices change" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></div>
            <div><label className="label" htmlFor="ce">Starts on</label><input id="ce" type="date" className="input" min={today()} value={f.effectiveFrom} onChange={(e) => setF({ ...f, effectiveFrom: e.target.value })} /></div>
            <div><Button size="sm" disabled={create.isPending || f.title.trim().length < 3 || f.reason.trim().length < 3 || !f.effectiveFrom} onClick={() => create.mutate()}>Start request</Button></div>
          </CardBody>
        </Card>
      ) : null}
    </>
  );
}
