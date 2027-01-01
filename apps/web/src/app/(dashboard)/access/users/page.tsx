'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Search } from 'lucide-react';
import { USERNAME_PATTERN } from '@fintrack/shared';
import { AccessCatalogue, AccessGrant, AccessUserDetail, AccessUserRow, api, Company } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const when = (v: string | null) => (v ? new Date(v).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

export default function UsersAndAccess() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'' | 'active' | 'disabled'>('');
  const [selected, setSelected] = useState<string | null>(null);
  const users = useQuery({ queryKey: ['access-users', companyId, search, status], enabled: !!companyId, queryFn: () => api<AccessUserRow[]>(`/access/users?companyId=${companyId}${search ? `&search=${encodeURIComponent(search)}` : ''}${status ? `&status=${status}` : ''}`) });
  const cat = useQuery({ queryKey: ['access-roles'], queryFn: () => api<AccessCatalogue>('/access/roles') });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const sel = selected ?? users.data?.[0]?.id ?? null;
  const detail = useQuery({ queryKey: ['access-user', sel], enabled: !!sel, queryFn: () => api<AccessUserDetail>(`/access/users/${sel}`) });

  const company = companies.data?.find((c) => c.id === companyId);
  const label = useMemo(() => new Map((cat.data?.roles ?? []).map((r) => [r.role, r.label])), [cat.data]);
  const scope = (g: { companyId: string | null; facilityId: string | null }) => {
    if (!g.companyId) return 'all companies';
    const c = companies.data?.find((x) => x.id === g.companyId);
    const f = c?.facilities.find((x) => x.id === g.facilityId);
    return f ? `${c?.code ?? ''} · ${f.code}` : c?.code ?? 'another company';
  };

  const refresh = () => ['access-users', 'access-user', 'access-requests'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const [add, setAdd] = useState({ email: '', displayName: '', username: '' });
  const create = useMutation({ mutationFn: () => api<AccessUserRow>('/access/users', { method: 'POST', body: JSON.stringify({ ...add, username: add.username || undefined }) }), onSuccess: (u) => { setAdd({ email: '', displayName: '', username: '' }); setSelected(u.id); refresh(); } });
  const [grant, setGrant] = useState({ role: '', facilityId: '', allCompanies: false, justification: '' });
  const ask = useMutation({
    mutationFn: (body: Record<string, unknown>) => api('/access/requests', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => { setGrant({ role: '', facilityId: '', allCompanies: false, justification: '' }); refresh(); },
  });
  const [reason, setReason] = useState('');
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: () => { setReason(''); refresh(); } });

  const [username, setUsername] = useState<{ id: string; value: string } | null>(null);
  const rename = useMutation({ mutationFn: (x: { id: string; value: string }) => api(`/access/users/${x.id}`, { method: 'PATCH', body: JSON.stringify({ username: x.value }) }), onSuccess: () => { setUsername(null); refresh(); } });

  const d = detail.data;
  const typedUsername = username && username.id === d?.id ? username.value : d?.username ?? '';
  const err = users.error ?? cat.error ?? detail.error ?? create.error ?? ask.error ?? act.error ?? rename.error;
  const requestGrant = () => ask.mutate({ userId: sel, kind: 'GRANT', role: grant.role, companyId: grant.allCompanies ? undefined : companyId, facilityId: grant.allCompanies || !grant.facilityId ? undefined : grant.facilityId, justification: grant.justification });
  const requestRevoke = (g: AccessGrant) => ask.mutate({ userId: sel, kind: 'REVOKE', role: g.role, companyId: g.companyId ?? undefined, facilityId: g.facilityId ?? undefined, justification: reason || 'No longer needed in this job' });

  const exportCsv = () => {
    const rows = [['Name', 'Email', 'Status', 'Role', 'Scope', 'Granted', 'Last sign-in', 'Linked to SynergyOne']];
    for (const u of users.data ?? []) for (const g of u.roles.length ? u.roles : [null]) rows.push([u.displayName, u.email, u.active ? 'Active' : 'Disabled', g ? label.get(g.role) ?? g.role : '', g ? scope(g) : '', g?.grantedAt?.slice(0, 10) ?? '', u.lastSignInAt?.slice(0, 16).replace('T', ' ') ?? '', u.linked ? 'Yes' : 'No']);
    const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `access-review-${company?.code ?? 'company'}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const paged = usePagedRows(users.data, `${status} ${search}`);
  return (
    <>
      <PageTitle title="Users & access" crumbs={[{ label: 'Control' }, { label: 'Users & access' }]} action={<Button variant="outline" size="sm" disabled={!users.data?.length} onClick={exportCsv}><Download size={16} />Access review (CSV)</Button>} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-7">
          <CardHeader
            title="People"
            subtitle={`Everyone with access to ${company?.name ?? 'this company'}. Roles change only when a second person approves.`}
            action={
              <div className="flex flex-wrap gap-2">
                <div className="relative"><Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-dark-6" /><input aria-label="Search people" className="input w-56 pl-9" placeholder="Name or email" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
                <select aria-label="Status" className="input w-32" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}><option value="">All</option><option value="active">Active</option><option value="disabled">Disabled</option></select>
              </div>
            }
          />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Person</TH><TH>Roles</TH><TH>Last sign-in</TH><TH>Status</TH></tr></THead>
              <tbody>
                {paged.rows.map((u) => (
                  <TR key={u.id} className={`cursor-pointer ${sel === u.id ? 'bg-primary/[0.06] dark:bg-white/5' : 'hover:bg-gray-1 dark:hover:bg-white/[0.02]'}`} onClick={() => setSelected(u.id)}>
                    <TD className="font-medium text-dark dark:text-white">{u.displayName}<div className="text-xs font-normal">{u.email}{u.username ? ` · ${u.username}` : ''}</div></TD>
                    <TD className="max-w-[260px] whitespace-normal">{u.roles.map((g) => <span key={g.id} className="mb-1 mr-1 inline-flex rounded-full bg-gray-2 px-2.5 py-0.5 text-xs dark:bg-white/5">{label.get(g.role) ?? g.role}{g.companyId !== companyId || g.facilityId ? <span className="ml-1 text-dark-6">({scope(g)})</span> : null}</span>)}{u.pendingRequests ? <span className="text-xs text-primary">{u.pendingRequests} awaiting approval</span> : null}</TD>
                    <TD>{u.lastSignInAt ? formatDate(u.lastSignInAt) : 'Never'}<div className="text-xs">{u.linked ? 'SynergyOne linked' : 'Not linked yet'}{u.openSessions ? ` · ${u.openSessions} open` : ''}</div></TD>
                    <TD><StatusBadge status={u.active ? 'ACTIVE' : 'DISABLED'} label={u.active ? 'Active' : 'Disabled'} /></TD>
                  </TR>
                ))}
                {!users.isLoading && !users.data?.length && <EmptyRow cols={4}>No one matches.</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...paged.pager} noun={['person', 'people']} />
          </div>
        </Card>

        <div className="col-span-12 space-y-4 xl:col-span-5 2xl:space-y-7">
          {d ? (
            <Card>
              <CardHeader title={d.displayName} subtitle={`${d.email} · added ${formatDate(d.createdAt)}${d.linked ? ' · signs in with SynergyOne' : ''}`} action={<StatusBadge status={d.active ? 'ACTIVE' : 'DISABLED'} label={d.active ? 'Active' : 'Disabled'} />} />
              <CardBody className="space-y-5 text-sm">
                {!d.active && <div className="rounded-[7px] bg-red-soft px-4 py-3 text-red">Disabled {formatDate(d.disabledAt)}{d.disabledReason ? `: ${d.disabledReason}` : ''}</div>}
                <div>
                  <h4 className="mb-2 font-medium text-dark dark:text-white">Roles</h4>
                  {d.roles.map((g) => (
                    <div key={g.id} className="flex items-center justify-between gap-3 border-b border-stroke py-2 last:border-0 dark:border-stroke-dark">
                      <span><span className="font-medium text-dark dark:text-white">{label.get(g.role) ?? g.role}</span> <span className="text-xs">{scope(g)}{g.grantedAt ? ` · since ${formatDate(g.grantedAt)}` : ''}</span></span>
                      <Button size="sm" variant="ghost" disabled={ask.isPending} onClick={() => requestRevoke(g)}>Ask to remove</Button>
                    </div>
                  ))}
                  {!d.roles.length && <p>No roles yet. The person cannot sign in until a role is approved.</p>}
                </div>

                {d.active && (
                  <div className="space-y-3 rounded-[10px] border border-stroke p-4 dark:border-stroke-dark">
                    <h4 className="font-medium text-dark dark:text-white">Ask for a role</h4>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div><label className="label" htmlFor="acc-role">Role</label><select id="acc-role" className="input" value={grant.role} onChange={(e) => setGrant({ ...grant, role: e.target.value })}><option value="">Select…</option>{(cat.data?.roles ?? []).map((r) => <option key={r.role} value={r.role}>{r.label}</option>)}</select></div>
                      <div><label className="label" htmlFor="acc-scope">Where</label><select id="acc-scope" className="input" value={grant.allCompanies ? '*' : grant.facilityId} onChange={(e) => setGrant({ ...grant, allCompanies: e.target.value === '*', facilityId: e.target.value === '*' ? '' : e.target.value })}><option value="">{company?.code ?? 'This company'}, all facilities</option>{company?.facilities.map((f) => <option key={f.id} value={f.id}>{company.code} · {f.name}</option>)}<option value="*">Every company</option></select></div>
                    </div>
                    <div><label className="label" htmlFor="acc-why">Why</label><input id="acc-why" className="input" placeholder="e.g. Joins the AP team from 1 December" value={grant.justification} onChange={(e) => setGrant({ ...grant, justification: e.target.value })} /></div>
                    <p className="text-xs">If the role conflicts with one the person holds (for example AP officer and treasury officer), explain why in at least 20 characters; the approver sees the conflict.</p>
                    <Button size="sm" disabled={!grant.role || grant.justification.trim().length < 5 || ask.isPending} onClick={requestGrant}>Send for approval</Button>
                  </div>
                )}

                <div className="space-y-2">
                  <h4 className="font-medium text-dark dark:text-white">Password sign-in</h4>
                  <p className="text-xs">{!d.passwordSetAt ? 'No password.' : d.passwordExpiresAt ? (new Date(d.passwordExpiresAt) > new Date() ? `Temporary password, not used yet. Works until ${when(d.passwordExpiresAt)}.` : 'The temporary password expired unused.') : `Password set ${formatDate(d.passwordSetAt)}.`} To give one, write a reason below and choose Ask for a password; whoever approves it sees a temporary password to pass on.{d.roles.length ? '' : ' They need an approved role first.'}</p>
                  <label className="label" htmlFor="acc-username">Username (optional; their email always works)</label>
                  <div className="flex gap-2">
                    <input id="acc-username" className="input" autoCapitalize="none" spellCheck={false} placeholder="e.g. jwanjiku" value={typedUsername} onChange={(e) => setUsername({ id: d.id, value: e.target.value.trim().toLowerCase() })} />
                    <Button size="sm" variant="outline" className="h-auto" disabled={typedUsername === (d.username ?? '') || (!!typedUsername && !USERNAME_PATTERN.test(typedUsername)) || rename.isPending} onClick={() => rename.mutate({ id: d.id, value: typedUsername })}>Save</Button>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="label" htmlFor="acc-reason">Reason (for removing, disabling, unlinking or a new password)</label>
                  <input id="acc-reason" className="input" placeholder="e.g. Left the organisation on 30 Nov" value={reason} onChange={(e) => setReason(e.target.value)} />
                  <div className="flex flex-wrap gap-2">
                    {d.active ? (
                      <Button size="sm" variant="outline" disabled={reason.trim().length < 3 || act.isPending} onClick={() => act.mutate({ path: `/access/users/${d.id}/disable`, body: { reason } })}>Disable now</Button>
                    ) : (
                      <Button size="sm" variant="outline" disabled={reason.trim().length < 5 || ask.isPending} onClick={() => ask.mutate({ userId: d.id, kind: 'ENABLE', justification: reason })}>Ask to enable</Button>
                    )}
                    <Button size="sm" variant="ghost" disabled={!d.sessions.some((s) => !s.revokedAt && new Date(s.expiresAt) > new Date()) || reason.trim().length < 3 || act.isPending} onClick={() => act.mutate({ path: `/auth/users/${d.id}/revoke-sessions`, body: { reason } })}>End sessions</Button>
                    {d.active && <Button size="sm" variant="ghost" disabled={!d.roles.length || reason.trim().length < 5 || ask.isPending} onClick={() => ask.mutate({ userId: d.id, kind: 'PASSWORD', justification: reason })}>Ask for a password</Button>}
                    <Button size="sm" variant="ghost" disabled={!d.linked || reason.trim().length < 3 || act.isPending} onClick={() => act.mutate({ path: `/access/users/${d.id}/unlink`, body: { reason } })}>Unlink SynergyOne</Button>
                  </div>
                </div>

                <div>
                  <h4 className="mb-2 font-medium text-dark dark:text-white">Requests</h4>
                  {d.requests.slice(0, 8).map((r) => (
                    <div key={r.id} className="flex items-start justify-between gap-3 border-b border-stroke py-2 last:border-0 dark:border-stroke-dark">
                      <span>{r.kind === 'ENABLE' ? 'Enable' : r.kind === 'PASSWORD' ? 'New password' : `${r.kind === 'GRANT' ? 'Grant' : 'Remove'} ${label.get(r.role ?? '') ?? r.role}`} <span className="text-xs">by {r.requester?.displayName ?? '—'} {formatDate(r.requestedAt)}{r.decider ? `, ${r.status.toLowerCase()} by ${r.decider.displayName}` : ''}</span></span>
                      <StatusBadge status={r.status} />
                    </div>
                  ))}
                  {!d.requests.length && <p>None.</p>}
                  <Link className="mt-2 inline-block text-xs font-medium text-primary" href="/access/requests">All access approvals</Link>
                </div>

                <div>
                  <h4 className="mb-2 font-medium text-dark dark:text-white">Recent sessions</h4>
                  {d.sessions.map((s) => <div key={s.id} className="text-xs">{when(s.createdAt)} · {s.revokedAt ? `ended ${when(s.revokedAt)} (${(s.revokedReason ?? '').toLowerCase().replace(/_/g, ' ')})` : new Date(s.expiresAt) > new Date() ? `open until ${when(s.expiresAt)}` : 'expired'}</div>)}
                  {!d.sessions.length && <p className="text-xs">No sessions yet.</p>}
                </div>
              </CardBody>
            </Card>
          ) : null}

          <Card>
            <CardHeader title="Add a person" subtitle="Use the email of their SynergyOne account, so their first sign-in links to this user. A username is only for signing in with a password." />
            <CardBody className="grid gap-3">
              <div><label className="label" htmlFor="acc-name">Name</label><input id="acc-name" className="input" value={add.displayName} onChange={(e) => setAdd({ ...add, displayName: e.target.value })} /></div>
              <div><label className="label" htmlFor="acc-email">Email</label><input id="acc-email" type="email" className="input" value={add.email} onChange={(e) => setAdd({ ...add, email: e.target.value })} /></div>
              <div><label className="label" htmlFor="acc-new-username">Username (optional)</label><input id="acc-new-username" className="input" autoCapitalize="none" spellCheck={false} value={add.username} onChange={(e) => setAdd({ ...add, username: e.target.value.trim().toLowerCase() })} /></div>
              <Button disabled={(!!add.username && !USERNAME_PATTERN.test(add.username)) || add.displayName.trim().length < 2 || !/^\S+@\S+\.\S+$/.test(add.email) || create.isPending} onClick={() => create.mutate()}>Add person</Button>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
