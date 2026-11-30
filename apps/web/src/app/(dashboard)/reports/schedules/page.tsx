'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { REPORT_SECTIONS } from '@fintrack/shared';
import { api, ReportScheduleRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const title = (c: string) => REPORT_SECTIONS.find((s) => s.code === c)?.title ?? c;
const when = (s: ReportScheduleRow) => s.frequency === 'DAILY' ? `Daily at ${s.timeOfDay}` : s.frequency === 'WEEKLY' ? `${DAYS[(s.dayOfWeek ?? 1) - 1]}s at ${s.timeOfDay}` : `Day ${s.dayOfMonth} of each month at ${s.timeOfDay}`;
const local = (iso: string, tz: string) => new Date(iso).toLocaleString('en-KE', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });

export default function Schedules() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const list = useQuery({ queryKey: ['report-schedules', companyId], enabled, queryFn: () => api<ReportScheduleRow[]>(`/reports/schedules?companyId=${companyId}`) });
  const people = useQuery({ queryKey: ['users', companyId], enabled, queryFn: () => api<{ id: string; displayName: string; email: string }[]>(`/reports/schedules/recipients?companyId=${companyId}`).catch(() => []) });
  const [f, setF] = useState({ name: 'Weekly cash & collections pack', frequency: 'WEEKLY' as 'DAILY' | 'WEEKLY' | 'MONTHLY', dayOfWeek: 1, dayOfMonth: 1, timeOfDay: '07:00', formats: ['PDF'] as string[], sections: ['CASH_POSITION', 'CASH_FORECAST', 'AR_AGEING', 'CLAIM_TO_CASH', 'KPI_SCORECARDS'] as string[], recipients: [] as string[] });
  const refresh = () => ['report-schedules', 'report-runs'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({
    mutationFn: () => api('/reports/schedules', { method: 'POST', body: JSON.stringify({ companyId, name: f.name, frequency: f.frequency, timeOfDay: f.timeOfDay, formats: f.formats, sections: REPORT_SECTIONS.map((s) => s.code).filter((c) => f.sections.includes(c)), recipients: f.recipients, ...(f.frequency === 'WEEKLY' ? { dayOfWeek: f.dayOfWeek } : f.frequency === 'MONTHLY' ? { dayOfMonth: f.dayOfMonth } : {}) }) }),
    onSuccess: refresh,
  });
  const patch = useMutation({ mutationFn: (x: { id: string; body: unknown }) => api(`/reports/schedules/${x.id}`, { method: 'PATCH', body: JSON.stringify(x.body) }), onSuccess: refresh });
  const runNow = useMutation({ mutationFn: (id: string) => api(`/reports/schedules/${id}/run-now`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const me = session.claims()?.sub;
  const toggle = (k: 'sections' | 'formats' | 'recipients', v: string) => setF({ ...f, [k]: f[k].includes(v) ? f[k].filter((x) => x !== v) : [...f[k], v] });
  const err = list.error ?? create.error ?? patch.error ?? runNow.error;

  return (
    <>
      <PageTitle title="Scheduled packs" crumbs={[{ label: 'Reporting', href: '/reports' }, { label: 'Schedules' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Schedules" subtitle="Each pack is built with its owner's access, at the local time shown (East Africa Time), and kept under Reports & packs" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Pack</TH><TH>When</TH><TH>Next run</TH><TH>Owner · recipients</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(list.data ?? []).map((s) => (
                  <TR key={s.id}>
                    <TD className="max-w-[280px] whitespace-normal font-medium">{s.name}<div className="text-xs font-normal">{s.sections.map(title).join(', ')}</div></TD>
                    <TD><StatusBadge status={s.frequency} /><div className="mt-0.5 text-xs">{when(s)} · {s.formats.map((x) => (x === 'XLSX' ? 'Excel' : x)).join(' + ')}</div></TD>
                    <TD className="text-xs">{s.active ? local(s.nextRunAt, s.timezone) : '—'}{s.lastRunAt && <div>last {local(s.lastRunAt, s.timezone)}</div>}</TD>
                    <TD className="max-w-[200px] whitespace-normal text-xs">{s.ownerName}{s.recipientNames.length > 0 && <div>to {s.recipientNames.join(', ')}</div>}</TD>
                    <TD><StatusBadge status={s.active ? 'ACTIVE' : 'PAUSED'} label={s.active ? 'Active' : 'Paused'} className={s.active ? 'bg-green-soft text-green' : ''} /></TD>
                    <TD className="text-right">
                      {s.ownerId === me && (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" variant="outline" disabled={runNow.isPending} onClick={() => runNow.mutate(s.id)}>Run now</Button>
                          <Button size="sm" variant="ghost" disabled={patch.isPending} onClick={() => patch.mutate({ id: s.id, body: { active: !s.active } })}>{s.active ? 'Pause' : 'Resume'}</Button>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
                {!list.isLoading && !list.data?.length && <EmptyRow cols={6}>No scheduled packs yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
          {runNow.isSuccess && <p className="px-6 pb-5 text-sm">Built. Find it under <a className="text-primary" href="/reports">Reports & packs</a>.</p>}
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="New schedule" />
          <CardBody className="space-y-3">
            <div><label className="label">Name</label><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Frequency</label><select className="input" value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value as typeof f.frequency })}><option value="DAILY">Daily</option><option value="WEEKLY">Weekly</option><option value="MONTHLY">Monthly</option></select></div>
              <div><label className="label">Time</label><input type="time" className="input" value={f.timeOfDay} onChange={(e) => setF({ ...f, timeOfDay: e.target.value })} /></div>
              {f.frequency === 'WEEKLY' && <div className="col-span-2"><label className="label">Day</label><select className="input" value={f.dayOfWeek} onChange={(e) => setF({ ...f, dayOfWeek: Number(e.target.value) })}>{DAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}</select></div>}
              {f.frequency === 'MONTHLY' && <div className="col-span-2"><label className="label">Day of month (1–28)</label><input type="number" min={1} max={28} className="input" value={f.dayOfMonth} onChange={(e) => setF({ ...f, dayOfMonth: Number(e.target.value) })} /></div>}
            </div>
            <div>
              <label className="label">Formats</label>
              <div className="flex gap-4 text-sm">{['PDF', 'XLSX'].map((x) => <label key={x} className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-primary" checked={f.formats.includes(x)} onChange={() => toggle('formats', x)} />{x === 'XLSX' ? 'Excel' : x}</label>)}</div>
            </div>
            <div>
              <label className="label">Sections</label>
              <div className="grid gap-1.5 text-sm sm:grid-cols-2 2xl:grid-cols-1">{REPORT_SECTIONS.map((s) => <label key={s.code} className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-primary" checked={f.sections.includes(s.code)} onChange={() => toggle('sections', s.code)} />{s.title}</label>)}</div>
            </div>
            {!!people.data?.length && (
              <div>
                <label className="label">Recipients (people who may open the files)</label>
                <div className="scrollbar-thin max-h-36 space-y-1.5 overflow-y-auto text-sm">{people.data.filter((p) => p.id !== me).map((p) => <label key={p.id} className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-primary" checked={f.recipients.includes(p.id)} onChange={() => toggle('recipients', p.id)} />{p.displayName}</label>)}</div>
              </div>
            )}
            <Button className="w-full" disabled={create.isPending || !f.sections.length || !f.formats.length || f.name.length < 2} onClick={() => create.mutate()}>Create schedule</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
