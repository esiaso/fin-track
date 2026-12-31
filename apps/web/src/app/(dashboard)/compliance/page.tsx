'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarCheck2, AlarmClock, AlertTriangle, Gauge } from 'lucide-react';
import { api, ComplianceCalendar, DueItemRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { DocumentsPanel } from '@/components/governance/documents-panel';
import { DUE_LABEL } from '@/components/governance/labels';
import { formatAmount, formatDate } from '@/lib/utils';

const iso = (d: Date) => d.toISOString().slice(0, 10);
function monthsFrom(offset: number, end = false) {
  const n = new Date();
  return iso(new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + offset + (end ? 1 : 0), end ? 0 : 1)));
}

export default function ComplianceCalendarPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [range, setRange] = useState({ from: monthsFrom(-1), to: monthsFrom(2, true) });
  const [selected, setSelected] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['compliance-calendar', companyId, range], enabled: !!companyId, queryFn: () => api<ComplianceCalendar>(`/governance/compliance/calendar?companyId=${companyId}&from=${range.from}&to=${range.to}`) });
  const items = useMemo(() => q.data?.items ?? [], [q.data]);
  const item = items.find((i) => i.id === selected) ?? null;
  const s = q.data?.summary;
  const paged = usePagedRows(items, `${range.from} ${range.to}`);
  return (
    <>
      <PageTitle
        title="Compliance calendar"
        crumbs={[{ label: 'Compliance' }, { label: 'Calendar' }]}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <input type="date" className="input w-auto" aria-label="From" value={range.from} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} />
            <input type="date" className="input w-auto" aria-label="To" value={range.to} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} />
            <ExportButtons section="COMPLIANCE_CALENDAR" params={{ from: range.from, to: range.to }} />
          </div>
        }
      />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {s ? (
        <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:mb-7 2xl:gap-7">
          <Stat icon={Gauge} label="Submitted on time" value={s.pct === null ? '—' : `${s.pct}%`} hint={`${s.onTime} of ${s.due} due so far (KPI 5.3)`} tone="#22AD5C" />
          <Stat icon={AlertTriangle} label="Overdue" value={String(s.overdue)} hint="Past the due date, not submitted" tone={s.overdue ? '#F23030' : '#22AD5C'} />
          <Stat icon={AlarmClock} label="Due soon" value={String(s.dueSoon)} hint="Due in the next 7 days" tone="#F59E0B" />
          <Stat icon={CalendarCheck2} label="In range" value={String(items.length)} hint={`${formatDate(range.from)} to ${formatDate(range.to)}`} tone="#5750F1" />
        </div>
      ) : null}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="Returns, payments and reports" subtitle="Generated from the obligations. Choose one to record its submission with the acknowledgement and proof." action={<Link className="text-sm font-medium text-primary" href="/compliance/obligations">Obligations</Link>} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Due</TH><TH>Obligation</TH><TH>Period</TH><TH className="text-right">Amount</TH><TH>Owner</TH><TH>State</TH></tr></THead>
              <tbody>
                {paged.rows.map((i) => (
                  <TR key={i.id} data-testid={`due-${i.code}-${i.periodLabel}`} className={`cursor-pointer ${selected === i.id ? 'bg-gray-2 dark:bg-white/5' : ''}`} onClick={() => setSelected(i.id)}>
                    <TD className="whitespace-nowrap">{formatDate(i.dueDate)}</TD>
                    <TD className="font-medium text-dark dark:text-white">{i.name}<div className="text-xs font-normal text-dark-5">{i.authority}</div></TD>
                    <TD>{i.periodLabel}{i.instalment ? ` · ${i.instalment} of 4` : ''}</TD>
                    <TD className="text-right tabular-nums">{i.amount ? formatAmount(i.amount, '') : ''}</TD>
                    <TD>{i.owner ?? i.ownerRole?.replace(/_/g, ' ').toLowerCase() ?? '—'}</TD>
                    <TD><StatusBadge status={i.state} label={DUE_LABEL[i.state]} /></TD>
                  </TR>
                ))}
                {!items.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'Nothing due in this range. Add obligations to build the calendar.'}</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...paged.pager} noun={['item', 'items']} />
          </div>
        </Card>
        <div className="space-y-4 2xl:space-y-7">
          {item ? <ItemCard key={item.id} item={item} canManage={!!q.data?.canManage} canAdmin={!!q.data?.canAdmin} onDone={() => qc.invalidateQueries({ queryKey: ['compliance-calendar'] })} /> : (
            <Card><CardBody className="text-sm text-dark-5">Choose an item to record its submission and attach the acknowledgement.</CardBody></Card>
          )}
        </div>
      </div>
    </>
  );
}

function ItemCard({ item: i, canManage, canAdmin, onDone }: { item: DueItemRow; canManage: boolean; canAdmin: boolean; onDone: () => void }) {
  const [f, setF] = useState({ submittedOn: new Date().toISOString().slice(0, 10), reference: '', note: '' });
  const [reason, setReason] = useState('');
  const act = useMutation({ mutationFn: (x: { path: string; body: unknown }) => api(`/governance/compliance/items/${i.id}${x.path}`, { method: 'POST', body: JSON.stringify(x.body) }), onSuccess: onDone });
  const open = !i.submittedOn && !i.notApplicable;
  return (
    <>
      <Card>
        <CardHeader title={`${i.name} · ${i.periodLabel}`} subtitle={`${i.authority}, due ${formatDate(i.dueDate)}`} action={<StatusBadge status={i.state} label={DUE_LABEL[i.state]} />} />
        <CardBody className="space-y-3 text-sm">
          {act.error ? <ErrorNotice error={act.error} /> : null}
          {i.submittedOn ? <p>Submitted {formatDate(i.submittedOn)} by <b>{i.submittedBy}</b>, reference <b>{i.reference}</b>{i.note ? `: ${i.note}` : ''}</p> : null}
          {i.notApplicable ? <p>Marked not applicable{i.note ? `: ${i.note}` : ''}</p> : null}
          {open && canManage ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label" htmlFor="son">Submitted on</label><input id="son" type="date" className="input" value={f.submittedOn} onChange={(e) => setF({ ...f, submittedOn: e.target.value })} /></div>
                <div><label className="label" htmlFor="sref">Acknowledgement</label><input id="sref" className="input" value={f.reference} placeholder="e.g. KRA-ACK-…" onChange={(e) => setF({ ...f, reference: e.target.value })} /></div>
              </div>
              <div><label className="label" htmlFor="snote">Note</label><input id="snote" className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></div>
              <Button size="sm" disabled={act.isPending || f.reference.trim().length < 2 || !i.documents} onClick={() => act.mutate({ path: '/submit', body: { submittedOn: f.submittedOn, reference: f.reference, note: f.note || undefined } })}>Record submission</Button>
              {!i.documents ? <p className="text-xs text-dark-5">Attach the acknowledgement or payment slip first.</p> : null}
            </>
          ) : null}
          {open && canAdmin ? (
            <div className="flex items-end gap-2 border-t border-stroke pt-3 dark:border-dark-3">
              <div className="flex-1"><label className="label" htmlFor="nareason">Not applicable because</label><input id="nareason" className="input" value={reason} onChange={(e) => setReason(e.target.value)} /></div>
              <Button size="sm" variant="outline" disabled={act.isPending || reason.trim().length < 3} onClick={() => act.mutate({ path: '/not-applicable', body: { reason } })}>Mark</Button>
            </div>
          ) : null}
        </CardBody>
      </Card>
      <DocumentsPanel entityType="COMPLIANCE_ITEM" entityId={i.id} title="Proof of submission" subtitle="Acknowledgement receipts and payment slips" onChange={onDone} />
    </>
  );
}
