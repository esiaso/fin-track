'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission, permissionsFor } from '@fintrack/shared';
import { api, Company, FopCatalogue, FopOwner, FopTarget, fopValue } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const firstOfMonth = () => { const d = new Date(); return new Date(Date.UTC(d.getFullYear(), d.getMonth(), 1)).toISOString().slice(0, 10); };

export default function FopTargets() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const claims = session.claims();
  const me = claims?.sub;
  const perms = useMemo(() => new Set(permissionsFor((claims?.roles ?? []).filter((r) => !r.companyId || r.companyId === companyId).map((r) => r.role))), [claims, companyId]);
  const canManage = perms.has(Permission.FOP_MANAGE);
  const canApprove = perms.has(Permission.FOP_APPROVE);

  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const cat = useQuery({ queryKey: ['fop-catalogue'], queryFn: () => api<FopCatalogue>('/fop/catalogue') });
  const owners = useQuery({ queryKey: ['fop-owners', companyId], enabled, queryFn: () => api<FopOwner[]>(`/fop/owners?companyId=${companyId}`) });
  const targets = useQuery({ queryKey: ['fop-targets', companyId], enabled, queryFn: () => api<FopTarget[]>(`/fop/targets?companyId=${companyId}`) });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const facilityName = (id: string | null) => (id ? facilities.find((f) => f.id === id)?.name ?? 'one facility' : 'Whole company');
  const kpis = cat.data?.kpis ?? [];
  const def = (code: string) => kpis.find((k) => k.code === code);

  const [o, setO] = useState({ kpiCode: '', userId: '', facilityId: '', effectiveFrom: firstOfMonth() });
  const [t, setT] = useState({ kpiCode: '', target: '', amber: '', facilityId: '', effectiveFrom: firstOfMonth(), note: '' });
  const [note, setNote] = useState<Record<string, string>>({});
  const okd = def(o.kpiCode);
  const candidates = useQuery({ queryKey: ['fop-candidates', companyId, o.kpiCode], enabled: enabled && canManage && !!o.kpiCode, queryFn: () => api<{ roleLabel: string; people: { id: string; name: string }[] }>(`/fop/owner-candidates?companyId=${companyId}&kpiCode=${o.kpiCode}`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['fop-owners'] }); qc.invalidateQueries({ queryKey: ['fop-targets'] }); qc.invalidateQueries({ queryKey: ['fop-register'] }); };
  const assign = useMutation({ mutationFn: () => api('/fop/owners', { method: 'POST', body: JSON.stringify({ companyId, kpiCode: o.kpiCode, userId: o.userId, effectiveFrom: o.effectiveFrom, facilityId: o.facilityId || undefined }) }), onSuccess: () => { setO({ ...o, userId: '' }); refresh(); } });
  const propose = useMutation({ mutationFn: () => api('/fop/targets', { method: 'POST', body: JSON.stringify({ companyId, kpiCode: t.kpiCode, target: t.target, amber: t.amber, effectiveFrom: t.effectiveFrom, facilityId: t.facilityId || undefined, note: t.note || undefined }) }), onSuccess: () => { setT({ ...t, target: '', amber: '', note: '' }); refresh(); } });
  const defaults = useMutation({ mutationFn: () => api<{ proposed: number; skipped: number }>('/fop/targets/defaults', { method: 'POST', body: JSON.stringify({ companyId, effectiveFrom: t.effectiveFrom }) }), onSuccess: refresh });
  const decide = useMutation({ mutationFn: (x: { id: string; approve: boolean }) => api(`/fop/targets/${x.id}/${x.approve ? 'approve' : 'reject'}`, { method: 'POST', body: JSON.stringify(note[x.id] ? { note: note[x.id] } : {}) }), onSuccess: refresh });
  const freeze = useMutation({ mutationFn: () => api<{ frozen: number }>('/fop/freeze', { method: 'POST', body: JSON.stringify({ companyId }) }), onSuccess: refresh });
  const err = cat.error ?? owners.error ?? targets.error ?? assign.error ?? propose.error ?? defaults.error ?? decide.error ?? freeze.error;
  const pending = (targets.data ?? []).filter((x) => x.status === 'DRAFT');
  const decided = (targets.data ?? []).filter((x) => x.status !== 'DRAFT');
  const pickKpi = (v: string, set: (code: string) => void) => <select className="input" value={v} onChange={(e) => set(e.target.value)}><option value="">Choose a KPI</option>{kpis.map((k) => <option key={k.code} value={k.code}>{k.ref} {k.name}</option>)}</select>;

  return (
    <>
      <PageTitle title="KPI owners & targets" crumbs={[{ label: 'Performance' }, { label: 'Finance operations KPIs', href: '/fop' }, { label: 'Owners & targets' }]} action={canManage ? <Button variant="outline" disabled={freeze.isPending || !enabled} onClick={() => freeze.mutate()}>{freeze.isPending ? 'Freezing…' : 'Freeze ended periods now'}</Button> : undefined} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {freeze.data && <p className="mb-4 text-sm">{freeze.data.frozen} result(s) frozen.</p>}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12">
          <CardHeader title="Targets awaiting approval" subtitle="A target applies only after someone other than the person who proposed it approves it. A reason is needed to reject." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>KPI</TH><TH>Scope</TH><TH className="text-right">Target</TH><TH className="text-right">Amber band</TH><TH>From</TH><TH>Proposed by</TH><TH /></tr></THead>
              <tbody>
                {pending.map((x) => {
                  const k = def(x.kpiCode);
                  const mine = x.proposedBy === me;
                  return (
                    <TR key={x.id}>
                      <TD className="max-w-[260px] whitespace-normal font-medium">{k ? `${k.ref} ${k.name}` : x.kpiCode}{x.note && <div className="text-xs font-normal">{x.note}</div>}</TD>
                      <TD>{facilityName(x.facilityId)}</TD>
                      <TD className="text-right">{k ? `${k.direction === 'LOWER' ? '≤' : '≥'} ${fopValue(x.target, k.unit)}` : x.target}</TD>
                      <TD className="text-right">{k ? fopValue(x.amber, k.unit) : x.amber}</TD>
                      <TD>{formatDate(x.effectiveFrom)}</TD>
                      <TD>{x.proposedByName ?? '—'}{mine && <div className="text-xs">you: someone else decides</div>}</TD>
                      <TD className="text-right">
                        {canApprove && !mine && (
                          <div className="flex items-center justify-end gap-2">
                            <input className="input h-8 w-40 text-xs" placeholder="Note (needed to reject)" value={note[x.id] ?? ''} onChange={(e) => setNote({ ...note, [x.id]: e.target.value })} />
                            <Button size="sm" variant="success" disabled={decide.isPending} onClick={() => decide.mutate({ id: x.id, approve: true })}>Approve</Button>
                            <Button size="sm" variant="ghost" disabled={decide.isPending || (note[x.id] ?? '').length < 3} onClick={() => decide.mutate({ id: x.id, approve: false })}>Reject</Button>
                          </div>
                        )}
                      </TD>
                    </TR>
                  );
                })}
                {!targets.isLoading && !pending.length && <EmptyRow cols={7}>Nothing awaiting approval.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        {canManage && (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title="Propose a target" subtitle="Green meets the target; amber misses it by no more than the amber band; red is beyond that. Percent targets cannot exceed 100." />
            <CardBody className="grid items-end gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2"><label className="label">KPI</label>{pickKpi(t.kpiCode, (code) => { const k = def(code); setT({ ...t, kpiCode: code, target: k?.defaultTarget ?? '', amber: k?.defaultAmber ?? '' }); })}</div>
              <div><label className="label">Target{def(t.kpiCode) ? ` (${def(t.kpiCode)!.direction === 'LOWER' ? 'at most' : 'at least'})` : ''}</label><input className="input" value={t.target} onChange={(e) => setT({ ...t, target: e.target.value })} /></div>
              <div><label className="label">Amber band</label><input className="input" value={t.amber} onChange={(e) => setT({ ...t, amber: e.target.value })} /></div>
              <div><label className="label">Scope</label><select className="input" value={t.facilityId} onChange={(e) => setT({ ...t, facilityId: e.target.value })}><option value="">Whole company</option>{def(t.kpiCode)?.facilityScoped !== false && facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></div>
              <div><label className="label">From</label><input type="date" className="input" value={t.effectiveFrom} onChange={(e) => setT({ ...t, effectiveFrom: e.target.value })} /></div>
              <div className="sm:col-span-2"><label className="label">Note</label><input className="input" value={t.note} onChange={(e) => setT({ ...t, note: e.target.value })} placeholder="Why this target" /></div>
              <Button disabled={propose.isPending || !t.kpiCode || !t.target || !t.amber} onClick={() => propose.mutate()}>Propose</Button>
              <Button variant="outline" disabled={defaults.isPending || !enabled} onClick={() => defaults.mutate()}>Propose framework defaults for all</Button>
              {defaults.data && <p className="text-xs sm:col-span-2">{defaults.data.proposed} proposed; {defaults.data.skipped} already had a target.</p>}
            </CardBody>
          </Card>
        )}

        {canManage && (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title="Name an owner" subtitle="The owner must hold the KPI's owner role in FinTrack (or the KPI owner role for people whose role lives in another app). The previous owner ends the day before." />
            <CardBody className="grid items-end gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2"><label className="label">KPI</label>{pickKpi(o.kpiCode, (code) => setO({ ...o, kpiCode: code, userId: '', facilityId: '' }))}</div>
              <div><label className="label">Person{candidates.data ? ` (${candidates.data.roleLabel})` : ''}</label><select className="input" value={o.userId} onChange={(e) => setO({ ...o, userId: e.target.value })}><option value="">Choose</option>{(candidates.data?.people ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
              <div><label className="label">Scope</label><select className="input" value={o.facilityId} onChange={(e) => setO({ ...o, facilityId: e.target.value })}><option value="">Whole company</option>{okd?.facilityScoped && facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select></div>
              <div><label className="label">From</label><input type="date" className="input" value={o.effectiveFrom} onChange={(e) => setO({ ...o, effectiveFrom: e.target.value })} /></div>
              <Button disabled={assign.isPending || !o.kpiCode || !o.userId} onClick={() => assign.mutate()}>Name owner</Button>
              {o.kpiCode && candidates.data && !candidates.data.people.length && <p className="text-xs text-amber sm:col-span-2">Nobody holds the {candidates.data.roleLabel} role yet. Give someone the role under Access first.</p>}
            </CardBody>
          </Card>
        )}

        <Card className="col-span-12 xl:col-span-6">
          <CardHeader title="Owners" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>KPI</TH><TH>Owner</TH><TH>Scope</TH><TH>Period</TH></tr></THead>
              <tbody>
                {(owners.data ?? []).map((x) => (
                  <TR key={x.id}>
                    <TD className="max-w-[240px] whitespace-normal font-medium">{def(x.kpiCode) ? `${def(x.kpiCode)!.ref} ${def(x.kpiCode)!.name}` : x.kpiCode}</TD>
                    <TD>{x.name ?? x.userId}</TD>
                    <TD>{facilityName(x.facilityId)}</TD>
                    <TD>{formatDate(x.effectiveFrom)} – {x.effectiveTo ? formatDate(x.effectiveTo) : 'now'}</TD>
                  </TR>
                ))}
                {!owners.isLoading && !owners.data?.length && <EmptyRow cols={4}>No owners named yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 xl:col-span-6">
          <CardHeader title="Decided targets" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>KPI</TH><TH className="text-right">Target</TH><TH>From</TH><TH>Status</TH><TH>Decided by</TH></tr></THead>
              <tbody>
                {decided.slice(0, 100).map((x) => {
                  const k = def(x.kpiCode);
                  return (
                    <TR key={x.id}>
                      <TD className="max-w-[220px] whitespace-normal font-medium">{k ? `${k.ref} ${k.name}` : x.kpiCode}<div className="text-xs font-normal">{facilityName(x.facilityId)}</div></TD>
                      <TD className="text-right">{k ? fopValue(x.target, k.unit) : x.target}</TD>
                      <TD>{formatDate(x.effectiveFrom)}</TD>
                      <TD><StatusBadge status={x.status} />{x.decisionNote && <div className="mt-0.5 max-w-[180px] whitespace-normal text-xs">{x.decisionNote}</div>}</TD>
                      <TD>{x.decidedByName ?? '—'}</TD>
                    </TR>
                  );
                })}
                {!targets.isLoading && !decided.length && <EmptyRow cols={5}>No decided targets yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
