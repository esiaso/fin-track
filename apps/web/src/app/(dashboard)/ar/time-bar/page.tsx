'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlarmClock, Ban, Building2 } from 'lucide-react';
import { api, TimeBarList } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

type PayerRow = TimeBarList['payers'][number];

export default function TimeBarPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [asOf, setAsOf] = useState(new Date().toISOString().slice(0, 10));
  const [all, setAll] = useState(false);
  const q = useQuery({ queryKey: ['time-bar', companyId, asOf, all], enabled: !!companyId, queryFn: () => api<TimeBarList>(`/feeds/time-bar?companyId=${companyId}&asOf=${asOf}${all ? '&all=true' : ''}`) });
  const d = q.data;
  const s = d?.summary;
  const paged = usePagedRows(d?.invoices, `${asOf} ${all}`);
  return (
    <>
      <PageTitle title="Claims time bar" crumbs={[{ label: 'Receivables', href: '/ar' }, { label: 'Claims time bar' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input type="date" className="input w-auto" aria-label="As of" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show every unclaimed invoice</label>
      </div>
      <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-3 2xl:gap-7">
        <Stat icon={AlarmClock} tone="#FFA70B" label="Deadline near" value={formatAmount(s?.nearValue)} hint={d ? `${s?.near} invoice(s) within ${d.warnDays} days of the payer's deadline` : undefined} />
        <Stat icon={Ban} tone="#D34053" label="Past the deadline" value={formatAmount(s?.pastValue)} hint={s ? `${s.past} invoice(s) the payer may refuse` : undefined} />
        <Stat icon={Building2} tone="#5750F1" label="Payers with no window set" value={String(s?.payersWithoutWindow ?? '—')} hint="their invoices are not checked" />
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="Unclaimed payer invoices" subtitle="The payer share is still open and on no claim. Submit these in CliniTrack before the deadline; fewest days left first." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Invoice</TH><TH>Payer</TH><TH>Deadline</TH><TH className="text-right">Days left</TH><TH className="text-right">Unclaimed</TH><TH>State</TH></tr></THead>
              <tbody>
                {paged.rows.map((r) => (
                  <TR key={r.invoiceId} data-testid={`timebar-${r.invoiceNumber}`}>
                    <TD className="font-medium text-dark dark:text-white">{r.invoiceNumber}<div className="text-xs font-normal text-dark-5">{formatDate(r.invoiceDate)} · {r.facility}</div></TD>
                    <TD>{r.payer.code}<div className="text-xs text-dark-5">{r.windowDays}-day window</div></TD>
                    <TD>{formatDate(r.deadline)}</TD>
                    <TD className="text-right">{r.daysLeft}</TD>
                    <TD className="text-right">{formatAmount(r.unclaimed, r.currency === 'KES' ? '' : r.currency)}</TD>
                    <TD><StatusBadge status={r.state} label={r.state === 'PAST' ? 'Past deadline' : r.state === 'NEAR' ? 'Deadline near' : 'In time'} /></TD>
                  </TR>
                ))}
                {!d?.invoices.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'No unclaimed invoice is near its deadline.'}</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...paged.pager} noun={['invoice', 'invoices']} />
          </div>
        </Card>
        <Card>
          <CardHeader title="Submission windows" subtitle="Days from the invoice date within which each payer accepts a claim. Blank means no limit." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Payer</TH><TH className="text-right">Days</TH></tr></THead>
              <tbody>
                {d?.payers.map((p) => <WindowRow key={p.id} p={p} companyId={companyId!} canSet={!!d?.canSetWindows} onDone={() => qc.invalidateQueries({ queryKey: ['time-bar'] })} />)}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}

function WindowRow({ p, companyId, canSet, onDone }: { p: PayerRow; companyId: string; canSet: boolean; onDone: () => void }) {
  const [days, setDays] = useState(p.submissionWindowDays == null ? '' : String(p.submissionWindowDays));
  const save = useMutation({
    mutationFn: () => api('/ar/payers', { method: 'POST', body: JSON.stringify({ companyId, code: p.code, name: p.name, type: p.type, creditTermsDays: p.creditTermsDays, submissionWindowDays: days.trim() ? Number(days) : null }) }),
    onSuccess: onDone,
  });
  const changed = days !== (p.submissionWindowDays == null ? '' : String(p.submissionWindowDays));
  return (
    <TR data-testid={`window-${p.code}`}>
      <TD className="font-medium text-dark dark:text-white">{p.code}<div className="text-xs font-normal text-dark-5">{p.name}</div>{save.error ? <ErrorNotice error={save.error} /> : null}</TD>
      <TD className="text-right">
        {canSet ? (
          <div className="flex items-center justify-end gap-2">
            <input className="input w-20 text-right" inputMode="numeric" aria-label={`Window for ${p.code}`} value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, ''))} />
            {changed ? <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>Save</Button> : null}
          </div>
        ) : p.submissionWindowDays ?? '—'}
      </TD>
    </TR>
  );
}
