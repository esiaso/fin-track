'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission, permissionsFor } from '@fintrack/shared';
import { api, LegalHold, PrivacyInventory, RetentionPolicy, RetentionRun, SUBJECT_LABEL } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const ACTION_LABEL = { REDACT: 'Redact', PURGE: 'Delete', REVIEW: 'Review only' } as const;
const years = (d: number) => { const y = Math.round(d / 365); return d >= 365 && d % 365 < 3 ? `${y} year${y === 1 ? '' : 's'}` : `${d} days`; };
const when = (iso: string) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });

export default function Retention() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const policies = useQuery({ queryKey: ['dp-policies'], queryFn: () => api<RetentionPolicy[]>('/privacy/retention/policies') });
  const holds = useQuery({ queryKey: ['dp-holds'], queryFn: () => api<LegalHold[]>('/privacy/holds') });
  // Retention runs cover every company, so only people with an all-companies grant can see or start them.
  const groupWide = permissionsFor((session.claims()?.roles ?? []).filter((r) => !r.companyId).map((r) => r.role)).has(Permission.PRIVACY_READ);
  const runs = useQuery({ queryKey: ['dp-runs'], enabled: groupWide, queryFn: () => api<RetentionRun[]>('/privacy/retention/runs') });
  const inv = useQuery({ queryKey: ['dp-inventory'], queryFn: () => api<PrivacyInventory>('/privacy/inventory') });
  const refresh = () => ['dp-policies', 'dp-holds', 'dp-runs'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const [edit, setEdit] = useState<{ code: string; days: string; note: string } | null>(null);
  const [hold, setHold] = useState({ scope: 'company', recordClass: '', reason: '' });
  const [release, setRelease] = useState<{ id: string; note: string } | null>(null);
  const [preview, setPreview] = useState<RetentionRun | null>(null);
  const save = useMutation({ mutationFn: () => api(`/privacy/retention/policies/${edit!.code}`, { method: 'PATCH', body: JSON.stringify({ retainDays: Number(edit!.days), note: edit!.note }) }), onSuccess: () => { setEdit(null); refresh(); } });
  const place = useMutation({ mutationFn: () => api('/privacy/holds', { method: 'POST', body: JSON.stringify({ ...(hold.scope === 'company' ? { companyId } : {}), ...(hold.recordClass ? { recordClass: hold.recordClass } : {}), reason: hold.reason }) }), onSuccess: () => { setHold({ scope: 'company', recordClass: '', reason: '' }); refresh(); } });
  const lift = useMutation({ mutationFn: () => api(`/privacy/holds/${release!.id}/release`, { method: 'POST', body: JSON.stringify({ note: release!.note }) }), onSuccess: () => { setRelease(null); refresh(); } });
  const dry = useMutation({ mutationFn: () => api<RetentionRun>('/privacy/retention/preview', { method: 'POST', body: '{}' }), onSuccess: (r) => { setPreview(r); refresh(); } });
  const run = useMutation({ mutationFn: () => api<RetentionRun>('/privacy/retention/run', { method: 'POST', body: '{}' }), onSuccess: () => { setPreview(null); refresh(); } });
  const me = session.claims()?.sub;
  const title = (c: string | null) => (c ? policies.data?.find((p) => p.code === c)?.title ?? c : 'All records');
  const err = policies.error ?? holds.error ?? runs.error ?? save.error ?? place.error ?? lift.error ?? dry.error ?? run.error;

  return (
    <>
      <PageTitle title="Retention & legal holds" crumbs={[{ label: 'Data protection' }, { label: 'Retention & holds' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Retention policy" subtitle="How long each kind of record is kept, under the Kenya Data Protection Act and tax law. Financial records are never deleted automatically." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Records</TH><TH>When due</TH><TH className="text-right">Keep for</TH><TH>Last change</TH><TH /></tr></THead>
              <tbody>
                {(policies.data ?? []).map((p) => (
                  <TR key={p.code}>
                    <TD className="max-w-[360px] whitespace-normal align-top"><span className="font-medium">{p.title}</span><div className="text-xs">{p.description}</div></TD>
                    <TD className="align-top"><StatusBadge status={p.action} label={ACTION_LABEL[p.action]} /><div className="mt-1 text-xs">{p.clock}</div></TD>
                    <TD className="text-right align-top">
                      {edit?.code === p.code ? (
                        <div className="flex flex-col items-end gap-2">
                          <input className="input h-8 w-24 text-right text-xs" value={edit.days} onChange={(e) => setEdit({ ...edit, days: e.target.value })} aria-label="Days" />
                          <input className="input h-8 w-48 text-xs" placeholder="Reason (minuted)" value={edit.note} onChange={(e) => setEdit({ ...edit, note: e.target.value })} />
                          <span className="text-xs">at least {p.minDays} days</span>
                        </div>
                      ) : (<><span className="font-medium text-dark dark:text-white">{years(p.retainDays)}</span><div className="text-xs">{p.isDefault ? 'proposed default' : `${p.retainDays} days`}</div></>)}
                    </TD>
                    <TD className="max-w-[200px] whitespace-normal align-top text-xs">{p.updatedAt ? <>{formatDate(p.updatedAt)} · {p.updatedBy}<div>{p.note}</div></> : '—'}</TD>
                    <TD className="text-right align-top">
                      {edit?.code === p.code ? (
                        <div className="flex justify-end gap-2"><Button size="sm" disabled={save.isPending || edit.note.length < 5 || Number(edit.days) < p.minDays} onClick={() => save.mutate()}>Save</Button><Button size="sm" variant="ghost" onClick={() => setEdit(null)}>Cancel</Button></div>
                      ) : <Button size="sm" variant="outline" onClick={() => setEdit({ code: p.code, days: String(p.retainDays), note: '' })}>Change</Button>}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Run retention" subtitle="The worker runs this every day. Preview shows what would change today without changing anything." />
          <CardBody className="space-y-4">
            {!groupWide && <p className="text-sm">Retention covers every company, so previewing, running and seeing runs needs a data protection grant for all companies.</p>}
            {groupWide && <div className="flex gap-2"><Button variant="outline" disabled={dry.isPending} onClick={() => dry.mutate()}>Preview</Button><Button disabled={run.isPending} onClick={() => run.mutate()}>Run now</Button></div>}
            {preview && (
              <div className="space-y-2 rounded-lg border border-stroke p-3 text-sm dark:border-stroke-dark">
                <p className="font-medium text-dark dark:text-white">Preview, {when(preview.startedAt)}</p>
                {(preview.results.classes ?? []).map((c) => (
                  <div key={c.recordClass} className="flex justify-between gap-3"><span>{title(c.recordClass)}</span><span className="text-right font-medium text-dark dark:text-white">{c.skipped ? <span className="text-amber">{c.skipped}</span> : `${c.eligible.toLocaleString()} ${c.action === 'REVIEW' ? 'past period' : 'due'}`}{c.heldCompanies.length > 0 && <span className="block text-xs font-normal text-amber">held: {c.heldCompanies.join(', ')}</span>}</span></div>
                ))}
              </div>
            )}
            {groupWide && <div>
              <p className="mb-2 font-medium text-dark dark:text-white">Recent runs</p>
              <div className="space-y-2 text-sm">
                {(runs.data ?? []).slice(0, 6).map((r) => (
                  <div key={r.id} className="flex justify-between gap-3 border-b border-stroke pb-2 last:border-0 dark:border-stroke-dark">
                    <span>{when(r.startedAt)}<span className="block text-xs">{r.triggeredByName ?? 'Unknown'}{r.dryRun ? ' · preview' : ''}</span></span>
                    <span className="text-right text-xs">{r.error ? <span className="text-red">failed</span> : (r.results.classes ?? []).filter((c) => c.affected > 0).map((c) => `${c.affected.toLocaleString()} ${c.action === 'REDACT' ? 'redacted' : 'deleted'}`).join(' · ') || (r.dryRun ? 'no changes made' : 'nothing due')}{!!r.results.legacyPayeeValuesSealed && <span className="block">{r.results.legacyPayeeValuesSealed} payee numbers encrypted</span>}</span>
                  </div>
                ))}
                {!runs.isLoading && !runs.data?.length && <p className="text-sm">No runs yet.</p>}
              </div>
            </div>}
          </CardBody>
        </Card>

        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Legal holds" subtitle="A hold stops retention (for example during a tax audit or a court case). Someone other than the person who placed it releases it." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Scope</TH><TH>Reason</TH><TH>Placed</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(holds.data ?? []).map((h) => (
                  <TR key={h.id}>
                    <TD className="font-medium">{title(h.recordClass)}<div className="text-xs font-normal">{h.company ? h.company.name : 'All companies'}</div></TD>
                    <TD className="max-w-[300px] whitespace-normal text-sm">{h.reason}{h.releaseNote && <div className="text-xs">Released: {h.releaseNote}</div>}</TD>
                    <TD className="text-xs">{formatDate(h.placedAt)}<div>{h.placedByName}</div></TD>
                    <TD><StatusBadge status={h.active ? 'HELD' : 'CLOSED'} label={h.active ? 'In force' : `Released ${formatDate(h.releasedAt!)}`} /></TD>
                    <TD className="text-right">
                      {h.active && (release?.id === h.id ? (
                        <div className="flex items-center justify-end gap-2"><input className="input h-8 w-44 text-xs" placeholder="Why it can be lifted" value={release.note} onChange={(e) => setRelease({ ...release, note: e.target.value })} /><Button size="sm" disabled={lift.isPending || release.note.length < 5} onClick={() => lift.mutate()}>Release</Button></div>
                      ) : h.placedBy === me ? <span className="text-xs">Another officer releases</span> : <Button size="sm" variant="outline" onClick={() => setRelease({ id: h.id, note: '' })}>Release</Button>)}
                    </TD>
                  </TR>
                ))}
                {!holds.isLoading && !holds.data?.length && <EmptyRow cols={5}>No legal holds.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Place a hold" />
          <CardBody className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Companies</label><select className="input" value={hold.scope} onChange={(e) => setHold({ ...hold, scope: e.target.value })}><option value="company">This company</option><option value="all">All companies</option></select></div>
              <div><label className="label">Records</label><select className="input" value={hold.recordClass} onChange={(e) => setHold({ ...hold, recordClass: e.target.value })}><option value="">All records</option>{(policies.data ?? []).filter((p) => p.action !== 'REVIEW').map((p) => <option key={p.code} value={p.code}>{p.title}</option>)}</select></div>
            </div>
            <div><label className="label">Reason</label><input className="input" value={hold.reason} placeholder="e.g. KRA audit FY2025, notice ref" onChange={(e) => setHold({ ...hold, reason: e.target.value })} /></div>
            <Button className="w-full" disabled={place.isPending || hold.reason.length < 5} onClick={() => place.mutate()}>Place hold</Button>
          </CardBody>
        </Card>

        <Card className="col-span-12">
          <CardHeader title="Personal data held" subtitle="Record of processing. FinTrack receives pseudonymous references from CliniTrack and PeopleTrack, never names, ID numbers or phone numbers of patients and staff." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>About</TH><TH>Data</TH><TH>Where</TH><TH>Purpose</TH><TH>Protection</TH></tr></THead>
              <tbody>
                {(inv.data?.inventory ?? []).map((r, i) => (
                  <TR key={i}>
                    <TD className="align-top font-medium">{r.subject === 'STAFF_USER' ? 'FinTrack users' : SUBJECT_LABEL[r.subject]}<div className="text-xs font-normal">from {r.source}</div></TD>
                    <TD className="max-w-[240px] whitespace-normal align-top text-sm">{r.data}</TD>
                    <TD className="max-w-[200px] whitespace-normal align-top text-xs">{r.where}</TD>
                    <TD className="max-w-[200px] whitespace-normal align-top text-xs">{r.purpose}</TD>
                    <TD className="max-w-[300px] whitespace-normal align-top text-xs">{r.protection}</TD>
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
