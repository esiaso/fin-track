'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, ClipboardList, TrendingDown } from 'lucide-react';
import { UNBILLED_ROOT_CAUSE_LABEL, UNBILLED_ROOT_CAUSES } from '@fintrack/shared';
import { api, UnbilledItemRow, UnbilledReport } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const pct = (x: string | null) => (x == null ? '—' : `${x}%`);
const firstOfMonth = () => `${new Date().toISOString().slice(0, 8)}01`;
const label = (k: string | null) => (k ? UNBILLED_ROOT_CAUSE_LABEL[k as keyof typeof UNBILLED_ROOT_CAUSE_LABEL] ?? k : null);

export default function UnbilledPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [from, setFrom] = useState(firstOfMonth());
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const [status, setStatus] = useState('OPEN');
  const [selected, setSelected] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['unbilled', companyId, from, to, status], enabled: !!companyId,
    queryFn: () => api<UnbilledReport>(`/feeds/unbilled?companyId=${companyId}&from=${from}&to=${to}&status=${status}`),
  });
  const d = q.data;
  const s = d?.summary;
  const x = d?.items.find((i) => i.id === selected) ?? null;
  const paged = usePagedRows(d?.items, `${from} ${to} ${status}`);
  return (
    <>
      <PageTitle title="Unbilled services" crumbs={[{ label: 'Receivables', href: '/ar' }, { label: 'Unbilled services' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <input type="date" className="input w-auto" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} />
        <span className="text-sm text-dark-5">to</span>
        <input type="date" className="input w-auto" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={CheckCircle2} tone="#219653" label="Billing completeness" value={pct(s?.completeness ?? null)} hint={s ? `${s.billed} of ${s.rendered} services billed over ${s.days} day(s)` : undefined} />
        <Stat icon={TrendingDown} tone="#D34053" label="Rendered but not billed" value={formatAmount(s?.gap)} hint={s ? `rendered ${formatAmount(s.renderedValue, '')}, billed ${formatAmount(s.billedValue, '')}` : undefined} />
        <Stat icon={ClipboardList} tone="#FFA70B" label="Still unbilled" value={formatAmount(s?.openValue)} hint={s ? `${s.openItems} service(s) open today` : undefined} />
        <Stat icon={AlertTriangle} tone="#D34053" label="Need a root cause" value={String(s?.needingNote ?? '—')} hint={d ? `unbilled ${d.noteAfterDays} or more days without a note` : undefined} />
      </div>
      <Card className="mb-4">
        <CardHeader title="Rendered versus billed by department" subtitle={d ? `From CliniTrack's daily summaries, ${formatDate(d.from)} to ${formatDate(d.to)}. Lowest completeness first.` : ''} />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Department</TH><TH className="text-right">Rendered</TH><TH className="text-right">Billed</TH><TH className="text-right">Completeness</TH><TH className="text-right">Value gap</TH><TH className="text-right">Open unbilled</TH></tr></THead>
            <tbody>
              {d?.departments.map((x) => (
                <TR key={x.code} data-testid={`dept-${x.code}`}>
                  <TD className="font-medium text-dark dark:text-white">{x.code}<div className="text-xs font-normal text-dark-5">{x.name ?? ''}</div></TD>
                  <TD className="text-right">{x.rendered}</TD>
                  <TD className="text-right">{x.billed}</TD>
                  <TD className="text-right">{pct(x.completeness)}</TD>
                  <TD className="text-right">{formatAmount(x.gap, '')}</TD>
                  <TD className="text-right">{x.openItems ? `${x.openItems} · ${formatAmount(x.openValue, '')}` : '—'}</TD>
                </TR>
              ))}
              {!d?.departments.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'CliniTrack has sent no daily summary for these dates.'}</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="Services not yet billed" subtitle="Each stays open until a later daily summary no longer lists it. Oldest first." action={
            <select className="input w-40" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="OPEN">Open</option><option value="CLEARED">Cleared in range</option><option value="ALL">All</option>
            </select>
          } />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Service</TH><TH>Department</TH><TH>Rendered</TH><TH className="text-right">Age</TH><TH className="text-right">Value</TH><TH>Root cause</TH></tr></THead>
              <tbody>
                {paged.rows.map((i) => (
                  <TR key={i.id} data-testid={`unbilled-${i.itemRef}`} className={`cursor-pointer ${selected === i.id ? 'bg-gray-2 dark:bg-white/5' : ''}`} onClick={() => setSelected(i.id)}>
                    <TD className="font-medium text-dark dark:text-white">{i.description}<div className="text-xs font-normal text-dark-5">{i.itemRef}{i.encounterRef ? ` · ${i.encounterRef}` : ''}{i.facility ? ` · ${i.facility}` : ''}</div></TD>
                    <TD>{i.departmentCode}</TD>
                    <TD>{formatDate(i.renderedAt)}</TD>
                    <TD className="text-right">{i.ageDays} d</TD>
                    <TD className="text-right">{formatAmount(i.value, '')}</TD>
                    <TD>{i.status === 'CLEARED' ? <StatusBadge status="CLEARED" label={`Billed ${formatDate(i.clearedOn)}`} /> : i.needsNote ? <StatusBadge status="NEEDS_NOTE" label="Needs a note" /> : label(i.rootCause) ?? <span className="text-xs text-dark-5">not yet due</span>}</TD>
                  </TR>
                ))}
                {!d?.items.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'Nothing unbilled.'}</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...paged.pager} noun={['service', 'services']} />
          </div>
        </Card>
        <div>{x ? <RootCause key={x.id} i={x} canNote={!!d?.canNote} onDone={() => qc.invalidateQueries({ queryKey: ['unbilled'] })} /> : <Card><CardBody className="text-sm text-dark-5">Choose a service to see it or record why it was not billed.</CardBody></Card>}</div>
      </div>
    </>
  );
}

function RootCause({ i, canNote, onDone }: { i: UnbilledItemRow; canNote: boolean; onDone: () => void }) {
  const [cause, setCause] = useState(i.rootCause ?? '');
  const [note, setNote] = useState(i.note ?? '');
  const save = useMutation({ mutationFn: () => api(`/feeds/unbilled/${i.id}/note`, { method: 'POST', body: JSON.stringify({ rootCause: cause, note }) }), onSuccess: onDone });
  return (
    <Card>
      <CardHeader title={i.description} subtitle={`${i.departmentCode} · rendered ${formatDate(i.renderedAt)} · ${formatAmount(i.value, i.currency)}`} action={<StatusBadge status={i.status} label={i.status === 'OPEN' ? 'Unbilled' : 'Billed'} />} />
      <CardBody className="space-y-3 text-sm">
        {save.error ? <ErrorNotice error={save.error} /> : null}
        <p className="text-dark-5">First listed {formatDate(i.firstSeenOn)}, last listed {formatDate(i.lastSeenOn)}{i.clearedOn ? `, gone from the list ${formatDate(i.clearedOn)}` : ''}.{i.serviceCode ? ` Service ${i.serviceCode}.` : ''}</p>
        {i.rootCause ? <p><span className="font-medium text-dark dark:text-white">{label(i.rootCause)}</span>: {i.note}<span className="block text-xs text-dark-5">{i.notedBy}{i.notedAt ? `, ${formatDate(i.notedAt)}` : ''}</span></p> : null}
        {canNote ? (
          <>
            <div><label className="label" htmlFor="rc">Root cause</label>
              <select id="rc" className="input" value={cause} onChange={(e) => setCause(e.target.value)}>
                <option value="">Choose…</option>{UNBILLED_ROOT_CAUSES.map((k) => <option key={k} value={k}>{UNBILLED_ROOT_CAUSE_LABEL[k]}</option>)}
              </select>
            </div>
            <div><label className="label" htmlFor="rn">What happened and what billing is doing</label><textarea id="rn" className="input" rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></div>
            <Button size="sm" disabled={save.isPending || !cause || note.trim().length < 5} onClick={() => save.mutate()}>{i.rootCause ? 'Update the note' : 'Save the note'}</Button>
          </>
        ) : null}
      </CardBody>
    </Card>
  );
}
