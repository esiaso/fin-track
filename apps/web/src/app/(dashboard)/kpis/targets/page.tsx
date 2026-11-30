'use client';

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, KPI_ROLE_LABEL, KpiCatalogue, KpiRole, KpiTargetSet } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), 1)).toISOString().slice(0, 10); };
const monthEnd = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth() + 1, 0)).toISOString().slice(0, 10); };
type Edit = Record<string, { target: string; weight: string }>;

export default function Targets() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const cat = useQuery({ queryKey: ['kpi-catalogue'], queryFn: () => api<KpiCatalogue>('/kpis/catalogue') });
  const sets = useQuery({ queryKey: ['kpi-target-sets', companyId], enabled, queryFn: () => api<KpiTargetSet[]>(`/kpis/target-sets?companyId=${companyId}`) });
  const [selected, setSelected] = useState<string | null>(null);
  const [f, setF] = useState({ role: 'DEBT_OFFICER' as KpiRole, periodFrom: monthStart(), periodTo: monthEnd() });
  const [edit, setEdit] = useState<Edit>({});
  const [note, setNote] = useState('');
  const refresh = () => qc.invalidateQueries({ queryKey: ['kpi-target-sets'] });
  const create = useMutation({ mutationFn: () => api<KpiTargetSet>('/kpis/target-sets', { method: 'POST', body: JSON.stringify({ companyId, ...f }) }), onSuccess: (s) => { refresh(); setSelected(s.id); } });
  const save = useMutation({ mutationFn: (s: KpiTargetSet) => api(`/kpis/target-sets/${s.id}`, { method: 'PATCH', body: JSON.stringify({ targets: s.targets.map((t) => ({ kpiCode: t.kpiCode, target: edit[t.kpiCode]?.target ?? t.target, weight: Number(edit[t.kpiCode]?.weight ?? t.weight), cap: t.cap })) }) }), onSuccess: refresh });
  const decide = useMutation({ mutationFn: (x: { id: string; approve: boolean }) => api(`/kpis/target-sets/${x.id}/${x.approve ? 'approve' : 'reject'}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) }), onSuccess: () => { setNote(''); refresh(); } });
  const me = session.claims()?.sub;
  const set = sets.data?.find((s) => s.id === selected) ?? sets.data?.[0];
  useEffect(() => setEdit({}), [set?.id]);
  const defs = useMemo(() => new Map((cat.data?.kpis ?? []).map((k) => [k.code, k])), [cat.data]);
  const weightTotal = set ? set.targets.reduce((a, t) => a + Number(edit[t.kpiCode]?.weight ?? t.weight), 0) : 0;
  const err = cat.error ?? sets.error ?? create.error ?? save.error ?? decide.error;

  return (
    <>
      <PageTitle title="Targets & weights" crumbs={[{ label: 'Performance' }, { label: 'Targets & weights' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-5">
          <CardHeader title="Target sets" subtitle="By role, facility and period. The defaults are proposals: nothing is scored until a second person approves." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Role</TH><TH>Period</TH><TH>Status</TH></tr></THead>
              <tbody>
                {(sets.data ?? []).map((s) => (
                  <TR key={s.id} className={`cursor-pointer ${set?.id === s.id ? 'bg-primary/[0.06] dark:bg-white/5' : 'hover:bg-gray-1 dark:hover:bg-white/[0.02]'}`} onClick={() => setSelected(s.id)}>
                    <TD className="font-medium">{KPI_ROLE_LABEL[s.role]}{s.fromDefaults && <div className="text-xs font-normal text-amber">default proposal</div>}</TD>
                    <TD>{formatDate(s.periodFrom)} – {formatDate(s.periodTo)}<div className="text-xs">{s.facilityId ? 'one facility' : 'all facilities'}</div></TD>
                    <TD><StatusBadge status={s.status} /></TD>
                  </TR>
                ))}
                {!sets.isLoading && !sets.data?.length && <EmptyRow cols={3}>No targets yet. Draft a set from the defaults below.</EmptyRow>}
              </tbody>
            </Table>
          </div>
          <CardBody className="grid items-end gap-3 border-t border-stroke sm:grid-cols-4 2xl:grid-cols-2 dark:border-stroke-dark">
            <div className="sm:col-span-4 2xl:col-span-2"><p className="font-medium text-dark dark:text-white">Draft a target set</p></div>
            <div><label className="label">Role</label><select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value as KpiRole })}>{(cat.data?.roles ?? []).map((r) => <option key={r} value={r}>{KPI_ROLE_LABEL[r]}</option>)}</select></div>
            <div><label className="label">From</label><input type="date" className="input" value={f.periodFrom} onChange={(e) => setF({ ...f, periodFrom: e.target.value })} /></div>
            <div><label className="label">To</label><input type="date" className="input" value={f.periodTo} onChange={(e) => setF({ ...f, periodTo: e.target.value })} /></div>
            <Button disabled={create.isPending || !enabled} onClick={() => create.mutate()}>Draft from defaults</Button>
          </CardBody>
        </Card>

        <Card className="col-span-12 2xl:col-span-7">
          {set ? (
            <>
              <CardHeader title={set.name} subtitle={`${KPI_ROLE_LABEL[set.role]} · ${formatDate(set.periodFrom)} to ${formatDate(set.periodTo)} · score cap ${set.params.scoreCap ?? 120}`} action={<StatusBadge status={set.status} />} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>KPI</TH><TH>Better when</TH><TH className="text-right">Target</TH><TH className="text-right">Weight</TH></tr></THead>
                  <tbody>
                    {set.targets.map((t) => {
                      const d = defs.get(t.kpiCode);
                      const e = edit[t.kpiCode];
                      return (
                        <TR key={t.kpiCode}>
                          <TD className="max-w-[340px] whitespace-normal"><span className="font-medium">{d?.name ?? t.kpiCode}</span>{d?.source === 'MANUAL' && <span className="ml-2 rounded-full bg-amber-soft px-2 py-0.5 text-xs text-amber">reviewer</span>}</TD>
                          <TD>{d?.direction === 'LOWER' ? 'lower' : 'higher'}</TD>
                          <TD className="text-right">{set.status === 'DRAFT' ? <input className="input h-8 w-28 text-right text-xs" value={e?.target ?? t.target} onChange={(x) => setEdit({ ...edit, [t.kpiCode]: { target: x.target.value, weight: e?.weight ?? String(t.weight) } })} /> : Number(t.target).toLocaleString('en-US')}</TD>
                          <TD className="text-right">{set.status === 'DRAFT' ? <input className="input h-8 w-16 text-right text-xs" value={e?.weight ?? String(t.weight)} onChange={(x) => setEdit({ ...edit, [t.kpiCode]: { weight: x.target.value, target: e?.target ?? t.target } })} /> : `${t.weight}%`}</TD>
                        </TR>
                      );
                    })}
                    <TR><TD className="font-medium">Total weight</TD><TD /><TD /><TD className={`text-right font-semibold ${weightTotal === 100 ? 'text-green' : 'text-red'}`}>{weightTotal}%</TD></TR>
                  </tbody>
                </Table>
              </div>
              <CardBody className="flex flex-wrap items-end gap-3 border-t border-stroke dark:border-stroke-dark">
                {set.status === 'DRAFT' && (
                  <>
                    <Button variant="outline" disabled={save.isPending || !Object.keys(edit).length || weightTotal !== 100} onClick={() => save.mutate(set)}>Save changes</Button>
                    <div className="min-w-[220px] flex-1"><label className="label">Decision note</label><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Required to reject" /></div>
                    <Button variant="success" disabled={decide.isPending || set.createdBy === me || !!Object.keys(edit).length} onClick={() => decide.mutate({ id: set.id, approve: true })}>Approve</Button>
                    <Button variant="ghost" disabled={decide.isPending || set.createdBy === me || note.length < 3} onClick={() => decide.mutate({ id: set.id, approve: false })}>Reject</Button>
                    {set.createdBy === me && <p className="w-full text-xs">You drafted this set, so someone else approves it.</p>}
                  </>
                )}
                {set.status !== 'DRAFT' && <p className="text-sm">{set.status === 'APPROVED' ? 'Approved' : set.status === 'REJECTED' ? 'Rejected' : 'Superseded'}{set.decidedAt && ` ${formatDate(set.decidedAt)}`}{set.decisionNote && `: ${set.decisionNote}`}</p>}
              </CardBody>
            </>
          ) : <CardBody>Select or draft a target set.</CardBody>}
        </Card>

        <Card className="col-span-12">
          <CardHeader title="KPI definitions" subtitle="What each KPI counts, what it leaves out, who it is attributed to and when its clock starts" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>KPI</TH><TH>Numerator ÷ denominator</TH><TH>Exclusions</TH><TH>Attribution · SLA clock</TH></tr></THead>
              <tbody>
                {(cat.data?.kpis ?? []).filter((k) => !set || k.role === set.role).map((k) => (
                  <TR key={k.code}>
                    <TD className="max-w-[200px] whitespace-normal align-top font-medium">{k.name}<div className="text-xs font-normal">{KPI_ROLE_LABEL[k.role]}</div></TD>
                    <TD className="max-w-[320px] whitespace-normal align-top text-xs">{k.numerator}<div className="my-1 border-t border-stroke dark:border-stroke-dark" />{k.denominator}</TD>
                    <TD className="max-w-[260px] whitespace-normal align-top text-xs">{k.exclusions}</TD>
                    <TD className="max-w-[300px] whitespace-normal align-top text-xs">{k.attribution}<div className="mt-1 text-dark-5 dark:text-dark-6">{k.slaClock}</div></TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
