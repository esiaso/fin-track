'use client';

import Link from 'next/link';
import { kenyaToday } from '@fintrack/shared';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarCheck2, AlarmClock, ClipboardCheck } from 'lucide-react';
import { api, TariffReviewList, TariffReviewRow, TariffSchedule } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { CHANGE_STATUS_LABEL, REVIEW_FREQUENCY_LABEL, REVIEW_STATE_LABEL } from '@/components/tariff/labels';
import { formatDate } from '@/lib/utils';

const today = () => kenyaToday();

export default function TariffReviewsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [year, setYear] = useState(today().slice(0, 4));
  const q = useQuery({ queryKey: ['tariff-reviews', companyId, year], enabled: !!companyId, queryFn: () => api<TariffReviewList>(`/tariff/reviews?companyId=${companyId}&year=${year}`) });
  const done = () => qc.invalidateQueries({ queryKey: ['tariff-reviews'] });
  const [f, setF] = useState({ departmentCode: '', name: '', frequency: 'QUARTERLY', firstDue: '' });
  const create = useMutation({ mutationFn: () => api('/tariff/reviews/schedules', { method: 'POST', body: JSON.stringify({ companyId, ...f }) }), onSuccess: () => { setF({ departmentCode: '', name: '', frequency: 'QUARTERLY', firstDue: '' }); done(); } });
  const [selected, setSelected] = useState<{ s: TariffSchedule; r: TariffReviewRow } | null>(null);
  const d = q.data;
  const pick = d && selected ? d.schedules.flatMap((s) => s.reviews.map((r) => ({ s, r }))).find((x) => x.r.id === selected.r.id) ?? null : null;
  return (
    <>
      <PageTitle title="Tariff reviews" crumbs={[{ label: 'Tariff', href: '/tariff' }, { label: 'Reviews' }]} />
      {q.error || create.error ? <div className="mb-4"><ErrorNotice error={q.error ?? create.error} /></div> : null}
      {d ? (
        <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-3 2xl:mb-7 2xl:gap-7">
          <Stat icon={ClipboardCheck} tone="#22AD5C" label="Done on time" value={`${d.summary.onTime} of ${d.summary.dueSoFar}`} hint={`reviews due so far in ${d.year}`} />
          <Stat icon={AlarmClock} tone="#F23030" label="Overdue" value={String(d.summary.overdue)} hint="past their due date and not done" />
          <Stat icon={CalendarCheck2} tone="#5750F1" label="Due within 30 days" value={String(d.summary.dueSoon)} hint={`${d.summary.scheduled} scheduled in ${d.year}`} />
        </div>
      ) : null}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="Departmental review schedule" subtitle="Each department's prices are reviewed on its schedule. A review that leads to new prices is completed once its change request is raised." action={<input className="input w-24" aria-label="Year" value={year} onChange={(e) => setYear(e.target.value)} />} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Department</TH><TH>Due</TH><TH>Done</TH><TH>Outcome</TH><TH>State</TH></tr></THead>
              <tbody>
                {d?.schedules.flatMap((s) => s.reviews.map((r) => (
                  <TR key={r.id} data-testid={`review-${s.departmentCode}-${r.dueDate}`} className={`cursor-pointer ${pick?.r.id === r.id ? 'bg-gray-2 dark:bg-white/5' : ''}`} onClick={() => setSelected({ s, r })}>
                    <TD className="font-medium text-dark dark:text-white">{s.departmentCode}<div className="text-xs font-normal text-dark-5">{s.name} · {REVIEW_FREQUENCY_LABEL[s.frequency]}{s.owner ? ` · ${s.owner.name}` : ''}</div></TD>
                    <TD className="whitespace-nowrap">{formatDate(r.dueDate)}</TD>
                    <TD className="whitespace-nowrap">{r.completedOn ? formatDate(r.completedOn) : '—'}</TD>
                    <TD>{r.outcome === 'CHANGE_REQUESTED' ? 'Prices changed' : r.outcome === 'NO_CHANGE' ? 'No change' : '—'}{r.requests.map((x) => <div key={x.id} className="text-xs"><Link href={`/tariff/changes/${x.id}`} className="text-primary">{x.requestNo}</Link> {CHANGE_STATUS_LABEL[x.status]}</div>)}</TD>
                    <TD><StatusBadge status={r.state} label={REVIEW_STATE_LABEL[r.state]} /></TD>
                  </TR>
                )))}
                {!d?.schedules.some((s) => s.reviews.length) && <EmptyRow cols={5}>{q.isLoading ? 'Loading…' : `No reviews scheduled in ${year}.`}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div>{pick ? <ReviewCard key={pick.r.id} s={pick.s} r={pick.r} canManage={!!d?.canManage} onDone={done} /> : <Card><CardBody className="text-sm text-dark-5">Choose a review to record it.</CardBody></Card>}</div>
      </div>
      {d?.canManage ? (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title="Schedule a department" subtitle="Reviews are laid out from the first due date to the end of next year and extended automatically." />
          <CardBody className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 xl:grid-cols-5">
            <div><label className="label" htmlFor="sd">Department code</label><input id="sd" className="input" placeholder="LAB" value={f.departmentCode} onChange={(e) => setF({ ...f, departmentCode: e.target.value.toUpperCase() })} /></div>
            <div><label className="label" htmlFor="sn">Name</label><input id="sn" className="input" placeholder="Laboratory" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
            <div><label className="label" htmlFor="sf">Frequency</label><select id="sf" className="input" value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value })}>{Object.entries(REVIEW_FREQUENCY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
            <div><label className="label" htmlFor="sfd">First due</label><input id="sfd" type="date" className="input" value={f.firstDue} onChange={(e) => setF({ ...f, firstDue: e.target.value })} /></div>
            <div className="flex items-end"><Button size="sm" disabled={create.isPending || !f.departmentCode || !f.firstDue} onClick={() => create.mutate()}>Add schedule</Button></div>
          </CardBody>
        </Card>
      ) : null}
    </>
  );
}

function ReviewCard({ s, r, canManage, onDone }: { s: TariffSchedule; r: TariffReviewRow; canManage: boolean; onDone: () => void }) {
  const { companyId } = useCompany();
  const router = useRouter();
  const [f, setF] = useState({ completedOn: today(), outcome: r.requests.length ? 'CHANGE_REQUESTED' : 'NO_CHANGE', notes: '' });
  const complete = useMutation({ mutationFn: () => api(`/tariff/reviews/${r.id}/complete`, { method: 'POST', body: JSON.stringify(f) }), onSuccess: onDone });
  const raise = useMutation({
    mutationFn: () => api<{ id: string }>('/tariff/changes', { method: 'POST', body: JSON.stringify({ companyId, title: `${s.name} review ${r.dueDate}`, reason: `Outcome of the ${s.departmentCode} tariff review due ${r.dueDate}`, effectiveFrom: today(), reviewId: r.id }) }),
    onSuccess: (x) => router.push(`/tariff/changes/${x.id}`),
  });
  return (
    <Card>
      <CardHeader title={`${s.departmentCode} review`} subtitle={`Due ${formatDate(r.dueDate)}`} action={<StatusBadge status={r.state} label={REVIEW_STATE_LABEL[r.state]} />} />
      <CardBody className="space-y-3 text-sm">
        {complete.error || raise.error ? <ErrorNotice error={complete.error ?? raise.error} /> : null}
        {r.completedOn ? (
          <p>Done {formatDate(r.completedOn)} by {r.completedBy}{r.notes ? `: ${r.notes}` : ''}.</p>
        ) : canManage ? (
          <>
            <Button size="sm" variant="outline" disabled={raise.isPending} onClick={() => raise.mutate()}>Start a price change from this review</Button>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label" htmlFor="rvd">Done on</label><input id="rvd" type="date" className="input" max={today()} value={f.completedOn} onChange={(e) => setF({ ...f, completedOn: e.target.value })} /></div>
              <div><label className="label" htmlFor="rvo">Outcome</label><select id="rvo" className="input" value={f.outcome} onChange={(e) => setF({ ...f, outcome: e.target.value })}><option value="NO_CHANGE">No change</option><option value="CHANGE_REQUESTED">Prices changed</option></select></div>
            </div>
            <div><label className="label" htmlFor="rvn">Notes</label><input id="rvn" className="input" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></div>
            <Button size="sm" disabled={complete.isPending} onClick={() => complete.mutate()}>Record review</Button>
          </>
        ) : <p className="text-dark-5">Not done yet.</p>}
      </CardBody>
    </Card>
  );
}
