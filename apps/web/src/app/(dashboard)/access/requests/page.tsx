'use client';

import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { AccessCatalogue, AccessRequestRow, api, Company } from '@/lib/api';
import { session } from '@/lib/session';
import { Card, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

export default function AccessApprovals() {
  const qc = useQueryClient();
  const me = session.claims()?.sub;
  const pending = useQuery({ queryKey: ['access-requests', 'PENDING'], queryFn: () => api<AccessRequestRow[]>('/access/requests?status=PENDING') });
  const history = useQuery({ queryKey: ['access-requests', 'all'], queryFn: () => api<AccessRequestRow[]>('/access/requests') });
  const cat = useQuery({ queryKey: ['access-roles'], queryFn: () => api<AccessCatalogue>('/access/roles') });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const label = useMemo(() => new Map((cat.data?.roles ?? []).map((r) => [r.role, r.label])), [cat.data]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const refresh = () => ['access-requests', 'access-users', 'access-user'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const err = pending.error ?? history.error ?? act.error;

  const scope = (r: AccessRequestRow) => {
    if (r.kind === 'ENABLE') return 'their existing roles';
    if (!r.companyId) return 'every company';
    const c = companies.data?.find((x) => x.id === r.companyId);
    const f = c?.facilities.find((x) => x.id === r.facilityId);
    return f ? `${c?.code} · ${f.name}` : c?.name ?? 'a company';
  };
  const what = (r: AccessRequestRow) => (r.kind === 'ENABLE' ? 'Enable the account' : `${r.kind === 'GRANT' ? 'Grant' : 'Remove'} ${label.get(r.role ?? '') ?? r.role}`);

  return (
    <>
      <PageTitle title="Access approvals" crumbs={[{ label: 'Control' }, { label: 'Access approvals' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <Card>
        <CardHeader title="Waiting for approval" subtitle="Approved by someone other than the person who asked, and never by the person whose access changes. Removing a role ends their sessions at once." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Person</TH><TH>Change</TH><TH>Why</TH><TH>Asked by</TH><TH /></tr></THead>
            <tbody>
              {(pending.data ?? []).map((r) => {
                const mine = r.requestedBy === me;
                const self = r.userId === me;
                return (
                  <TR key={r.id}>
                    <TD className="font-medium text-dark dark:text-white">{r.user?.displayName}<div className="text-xs font-normal">{r.user?.email}</div></TD>
                    <TD>{what(r)}<div className="text-xs">{scope(r)}</div></TD>
                    <TD className="max-w-[320px] whitespace-normal">
                      {r.justification}
                      {r.conflicts.map((c) => <div key={c.roles.join('+')} className="mt-1 flex items-start gap-1.5 rounded-md bg-amber-soft px-2 py-1 text-xs text-dark dark:text-white"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber" />Conflicts with {label.get(c.roles[0] === r.role ? c.roles[1] : c.roles[0]) ?? c.roles.join(' + ')}: {c.reason}</div>)}
                    </TD>
                    <TD>{r.requester?.displayName}<div className="text-xs">{formatDate(r.requestedAt)}</div></TD>
                    <TD className="text-right">
                      {mine ? (
                        <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/access/requests/${r.id}/cancel` })}>Cancel</Button>
                      ) : self ? (
                        <span className="text-xs">About you: someone else decides</span>
                      ) : (
                        <div className="flex flex-col items-end gap-2">
                          <input aria-label={`Note for ${r.user?.displayName}`} className="input h-9 w-56 text-xs" placeholder="Note (needed to reject)" value={notes[r.id] ?? ''} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} />
                          <div className="flex gap-2">
                            <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/access/requests/${r.id}/approve`, body: notes[r.id]?.trim() ? { note: notes[r.id].trim() } : {} })}>Approve</Button>
                            <Button size="sm" variant="ghost" disabled={act.isPending || (notes[r.id] ?? '').trim().length < 3} onClick={() => act.mutate({ path: `/access/requests/${r.id}/reject`, body: { note: notes[r.id].trim() } })}>Reject</Button>
                          </div>
                        </div>
                      )}
                    </TD>
                  </TR>
                );
              })}
              {!pending.isLoading && !pending.data?.length && <EmptyRow cols={5}>Nothing waiting.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Decided" />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Person</TH><TH>Change</TH><TH>Asked</TH><TH>Decided</TH><TH>Status</TH></tr></THead>
            <tbody>
              {(history.data ?? []).filter((r) => r.status !== 'PENDING').slice(0, 100).map((r) => (
                <TR key={r.id}>
                  <TD className="font-medium text-dark dark:text-white">{r.user?.displayName}</TD>
                  <TD>{what(r)}<div className="text-xs">{scope(r)}{r.conflicts.length ? ' · with a conflict' : ''}</div></TD>
                  <TD>{r.requester?.displayName}<div className="text-xs">{formatDate(r.requestedAt)}</div></TD>
                  <TD>{r.decider?.displayName ?? '—'}<div className="text-xs">{formatDate(r.decidedAt)}{r.decisionNote ? ` · ${r.decisionNote}` : ''}</div></TD>
                  <TD><StatusBadge status={r.status} /></TD>
                </TR>
              ))}
              {!history.isLoading && !history.data?.some((r) => r.status !== 'PENDING') && <EmptyRow cols={5}>Nothing decided yet.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
