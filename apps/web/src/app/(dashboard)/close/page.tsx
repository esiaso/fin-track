'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, AlertTriangle, BadgeCheck, ChevronDown, ChevronRight } from 'lucide-react';
import { api, CloseChecklist, CloseItem, Period } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** The period to start on: the earliest open period that has ended, else the latest open one. */
function defaultPeriod(periods: Period[]): string {
  const today = new Date().toISOString().slice(0, 10);
  const open = periods.filter((p) => p.status === 'OPEN');
  return (open.find((p) => p.endDate.slice(0, 10) < today) ?? open[open.length - 1] ?? periods[periods.length - 1])?.id ?? '';
}
const when = (s: string) => new Date(s).toLocaleString('en-KE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export default function CloseChecklistPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const periods = useQuery({ queryKey: ['periods', companyId], enabled: !!companyId, queryFn: () => api<Period[]>(`/periods?companyId=${companyId}`) });
  const [periodId, setPeriodId] = useState('');
  useEffect(() => {
    if (periods.data && !periods.data.some((p) => p.id === periodId)) setPeriodId(defaultPeriod(periods.data));
  }, [periods.data, periodId]);
  const c = useQuery({ queryKey: ['close-checklist', periodId], enabled: !!periodId, queryFn: () => api<CloseChecklist>(`/close/periods/${periodId}/checklist`) });
  const refresh = () => ['close-checklist', 'periods'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const [open, setOpen] = useState<string | null>(null);
  const [reason, setReason] = useState<Record<string, string>>({});
  const p = c.data?.period;
  const sorted = useMemo(() => {
    const rank = { EXCEPTION: 0, SIGNED_OFF: 1, PASS: 2 } as const;
    return [...(c.data?.items ?? [])].sort((a, b) => rank[a.status] - rank[b.status]);
  }, [c.data]);

  return (
    <>
      <PageTitle
        title="Month-end close"
        crumbs={[{ label: 'General ledger', href: '/journals' }, { label: 'Close checklist' }]}
        action={
          <select className="input w-auto" aria-label="Period" value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
            {periods.data?.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.status.replace('_', ' ').toLowerCase()}</option>)}
          </select>
        }
      />
      {c.error || act.error ? <div className="mb-4"><ErrorNotice error={c.error ?? act.error} /></div> : null}

      {c.data && p ? (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
            <Stat icon={BadgeCheck} label={`Period ${p.code}`} value={p.status.replace('_', ' ').toLowerCase().replace(/^\w/, (x) => x.toUpperCase())} hint={`${formatDate(p.startDate)} to ${formatDate(p.endDate)}`} tone="#5750F1" />
            <Stat icon={CheckCircle2} label="Passed" value={`${c.data.passed} of ${c.data.items.length}`} hint="Measured live from the ledgers" tone="#22AD5C" />
            <Stat icon={BadgeCheck} label="Signed off" value={String(c.data.signedOff)} hint="Accepted by the finance controller" tone="#3C50E0" />
            <Stat icon={AlertTriangle} label="Need attention" value={String(c.data.exceptions)} hint={c.data.ready ? 'Ready to close' : 'Fix or sign off before closing'} tone={c.data.exceptions ? '#F59E0B' : '#22AD5C'} />
          </div>

          <Card className="mt-4 2xl:mt-7">
            <CardHeader
              title={`Close checklist · ${p.code}`}
              subtitle={`Checked ${when(c.data.checkedAt)}. Soft-close and lock need every item to pass or carry a controller sign-off; a sign-off lapses if the figures change.`}
              action={
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" size="sm" onClick={() => c.refetch()}>Re-check</Button>
                  {p.status === 'OPEN' && <Button size="sm" disabled={!c.data.ready || act.isPending} onClick={() => act.mutate({ path: `/periods/${p.id}/soft-close` })}>Soft close {p.code}</Button>}
                  {p.status !== 'LOCKED' && <Button size="sm" variant="danger" disabled={!c.data.ready || act.isPending} onClick={() => window.confirm(`Lock ${p.code}? This is final.`) && act.mutate({ path: `/periods/${p.id}/lock` })}>Lock</Button>}
                </div>
              }
            />
            <CardBody className="space-y-3">
              {sorted.map((i) => (
                <ItemRow
                  key={i.code}
                  item={i}
                  expanded={open === i.code}
                  toggle={() => setOpen(open === i.code ? null : i.code)}
                  locked={p.status === 'LOCKED'}
                  reason={reason[i.code] ?? ''}
                  setReason={(v) => setReason({ ...reason, [i.code]: v })}
                  busy={act.isPending}
                  signOff={() => act.mutate({ path: `/close/periods/${p.id}/signoffs`, body: { itemCode: i.code, reason: reason[i.code] } }, { onSuccess: () => setReason({ ...reason, [i.code]: '' }) })}
                  revoke={(id) => act.mutate({ path: `/close/signoffs/${id}/revoke`, body: { reason: 'Withdrawn from the close checklist' } })}
                />
              ))}
            </CardBody>
          </Card>

          <Card className="mt-4 2xl:mt-7">
            <CardHeader title="Sign-off history" subtitle="Every sign-off for this period, including withdrawn and superseded ones." />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Item</TH><TH>Accepted</TH><TH>Reason</TH><TH>Signed</TH><TH>Withdrawn</TH></tr></THead>
                <tbody>
                  {c.data.history.map((h) => (
                    <TR key={h.id}>
                      <TD className="font-medium text-dark dark:text-white">{c.data!.items.find((i) => i.code === h.itemCode)?.title ?? h.itemCode}</TD>
                      <TD className="max-w-[320px] whitespace-normal">{h.summary}</TD>
                      <TD className="max-w-[320px] whitespace-normal">{h.reason}</TD>
                      <TD>{h.signedBy}<div className="text-xs">{when(h.signedAt)}</div></TD>
                      <TD>{h.revokedAt ? <>{h.revokedBy}<div className="text-xs">{when(h.revokedAt)}</div></> : '—'}</TD>
                    </TR>
                  ))}
                  {!c.data.history.length && <EmptyRow cols={5}>No sign-offs yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </>
      ) : null}
    </>
  );
}

function ItemRow({ item: i, expanded, toggle, locked, reason, setReason, busy, signOff, revoke }: {
  item: CloseItem; expanded: boolean; toggle: () => void; locked: boolean; reason: string; setReason: (v: string) => void; busy: boolean; signOff: () => void; revoke: (id: string) => void;
}) {
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <div data-testid={`close-item-${i.code}`} className="rounded-[10px] border border-stroke dark:border-dark-3">
      <button className="flex w-full flex-wrap items-center gap-3 px-4 py-3 text-left" onClick={toggle}>
        <Chevron size={16} className="shrink-0 text-dark-5" />
        <span className="min-w-[220px] flex-1">
          <span className="font-semibold text-dark dark:text-white">{i.title}</span>
          <span className="block text-sm text-dark-5 dark:text-dark-6">{i.summary}</span>
        </span>
        <StatusBadge status={i.status} label={i.status === 'PASS' ? 'Passed' : i.status === 'SIGNED_OFF' ? 'Signed off' : 'Needs attention'} />
      </button>
      {expanded ? (
        <div className="space-y-3 border-t border-stroke px-4 py-3 text-sm dark:border-dark-3">
          <p className="text-dark-5 dark:text-dark-6">{i.description} <Link className="font-medium text-primary" href={i.link}>Open</Link></p>
          {i.rows.length ? (
            <Table>
              <THead><tr><TH>Reference</TH><TH>Detail</TH><TH className="text-right">Amount</TH><TH>Note</TH></tr></THead>
              <tbody>
                {i.rows.map((r, n) => (
                  <TR key={`${r.ref}-${n}`}>
                    <TD className="font-medium text-dark dark:text-white">{r.ref}</TD>
                    <TD className="max-w-[320px] whitespace-normal">{r.label}</TD>
                    <TD className="text-right tabular-nums">{r.amount ? formatAmount(r.amount, r.currency ?? '') : '—'}</TD>
                    <TD className="max-w-[320px] whitespace-normal">{r.note ?? ''}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : null}
          {i.signoff ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[7px] bg-blue-soft px-4 py-3 text-dark dark:text-white">
              <span>Signed off by <b>{i.signoff.signedBy}</b> on {when(i.signoff.signedAt)}: “{i.signoff.reason}”</span>
              {!locked && <Button size="sm" variant="ghost" disabled={busy} onClick={() => revoke(i.signoff!.id)}>Withdraw</Button>}
            </div>
          ) : null}
          {i.lapsedSignoff ? (
            <div className="rounded-[7px] bg-amber-soft px-4 py-3 text-dark dark:text-white">
              The sign-off by {i.lapsedSignoff.signedBy} (“{i.lapsedSignoff.reason}”) covered “{i.lapsedSignoff.summary}”. The figures have changed since, so it no longer counts.
            </div>
          ) : null}
          {i.status === 'EXCEPTION' && !locked ? (
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[280px] flex-1">
                <label className="label" htmlFor={`reason-${i.code}`}>Controller sign-off reason</label>
                <input id={`reason-${i.code}`} className="input" value={reason} placeholder="Why this can be carried into the next period" onChange={(e) => setReason(e.target.value)} />
              </div>
              <Button size="sm" disabled={busy || reason.trim().length < 3} onClick={signOff}>Sign off</Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
