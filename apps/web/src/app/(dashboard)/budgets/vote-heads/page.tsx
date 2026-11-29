'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { Account, api, Company, VoteHead } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

export default function VoteHeads() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const heads = useQuery({ queryKey: ['bg-vote-heads', companyId], enabled, queryFn: () => api<VoteHead[]>(`/budgets/vote-heads?companyId=${companyId}`) });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const refresh = () => ['bg-vote-heads', 'bg-position'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const [vh, setVh] = useState({ code: '', name: '', description: '', facilityId: '', parentId: '' });
  const [map, setMap] = useState({ voteHeadId: '', accountId: '', facilityId: '' });

  const save = useMutation({
    mutationFn: () => api('/budgets/vote-heads', { method: 'POST', body: JSON.stringify({ companyId, code: vh.code, name: vh.name, description: vh.description || undefined, facilityId: vh.facilityId || undefined, parentId: vh.parentId || undefined }) }),
    onSuccess: () => { setVh({ code: '', name: '', description: '', facilityId: '', parentId: '' }); refresh(); },
  });
  const mapAcc = useMutation({
    mutationFn: () => api(`/budgets/vote-heads/${map.voteHeadId}/accounts`, { method: 'POST', body: JSON.stringify({ accountId: map.accountId, facilityId: map.facilityId || undefined }) }),
    onSuccess: () => { setMap({ ...map, accountId: '' }); refresh(); },
  });
  const unmap = useMutation({ mutationFn: (id: string) => api(`/budgets/vote-head-accounts/${id}`, { method: 'DELETE' }), onSuccess: refresh });
  const mapped = new Map((heads.data ?? []).flatMap((h) => h.accounts.filter((m) => !m.facilityId).map((m) => [m.accountId, h.code] as const)));
  const consuming = (accounts.data ?? []).filter((a) => (a.type === 'EXPENSE' || a.type === 'ASSET') && a.controlType === 'NONE' && a.active);
  const unmappedExpense = consuming.filter((a) => a.type === 'EXPENSE' && !mapped.has(a.id));
  const facCode = (id: string | null) => facilities.find((f) => f.id === id)?.code;
  const err = heads.error ?? save.error ?? mapAcc.error ?? unmap.error;

  return (
    <>
      <PageTitle title="Vote heads & mapping" crumbs={[{ label: 'Budgets', href: '/budgets' }, { label: 'Vote heads & mapping' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-8">
          <CardHeader title="Vote heads" subtitle="Actuals reach a vote head only through its GL accounts; commitments follow the PO line's expense code to the same account" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Code</TH><TH>Name</TH><TH>Scope</TH><TH>GL accounts</TH><TH>Status</TH></tr></THead>
              <tbody>
                {(heads.data ?? []).map((h) => (
                  <TR key={h.id}>
                    <TD className="font-medium">{h.code}</TD>
                    <TD className="whitespace-normal">{h.name}{h.parentId && <div className="text-xs">under {heads.data?.find((p) => p.id === h.parentId)?.code}</div>}</TD>
                    <TD>{facCode(h.facilityId) ?? 'All facilities'}</TD>
                    <TD className="whitespace-normal">
                      <div className="flex flex-wrap gap-1.5">
                        {h.accounts.map((m) => (
                          <span key={m.id} className="inline-flex items-center gap-1 rounded-full bg-gray-2 px-2.5 py-0.5 text-xs dark:bg-white/5">
                            {m.account?.code} {m.account?.name}{m.facilityId ? ` · ${facCode(m.facilityId)}` : ''}
                            <button aria-label="Remove mapping" className="text-dark-5 hover:text-red" onClick={() => unmap.mutate(m.id)}><X size={12} /></button>
                          </span>
                        ))}
                        {!h.accounts.length && <span className="text-xs">none</span>}
                      </div>
                    </TD>
                    <TD><StatusBadge status={h.active ? 'OPEN' : 'CLOSED'} label={h.active ? 'Active' : 'Inactive'} /></TD>
                  </TR>
                ))}
                {!heads.isLoading && !heads.data?.length && <EmptyRow cols={5}>No vote heads yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="col-span-12 space-y-4 xl:col-span-4 2xl:space-y-7">
          <Card>
            <CardHeader title="Add or update a vote head" />
            <CardBody className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label">Code</label><input className="input" placeholder="VH-DRUGS" value={vh.code} onChange={(e) => setVh({ ...vh, code: e.target.value.toUpperCase() })} /></div>
                <div><label className="label">Facility</label><select className="input" value={vh.facilityId} onChange={(e) => setVh({ ...vh, facilityId: e.target.value })}><option value="">All</option>{facilities.map((f) => <option key={f.id} value={f.id}>{f.code}</option>)}</select></div>
              </div>
              <div><label className="label">Name</label><input className="input" value={vh.name} onChange={(e) => setVh({ ...vh, name: e.target.value })} /></div>
              <div><label className="label">Parent (optional)</label><select className="input" value={vh.parentId} onChange={(e) => setVh({ ...vh, parentId: e.target.value })}><option value="">—</option>{(heads.data ?? []).map((h) => <option key={h.id} value={h.id}>{h.code}</option>)}</select></div>
              <Button className="w-full" disabled={!vh.code || !vh.name || save.isPending} onClick={() => save.mutate()}>Save vote head</Button>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Map a GL account" subtitle="Expense or capital (asset) accounts; a facility mapping overrides the default" />
            <CardBody className="space-y-3">
              <div><label className="label">Vote head</label><select className="input" value={map.voteHeadId} onChange={(e) => setMap({ ...map, voteHeadId: e.target.value })}><option value="">Select…</option>{(heads.data ?? []).filter((h) => h.active).map((h) => <option key={h.id} value={h.id}>{h.code} · {h.name}</option>)}</select></div>
              <div><label className="label">Account</label><select className="input" value={map.accountId} onChange={(e) => setMap({ ...map, accountId: e.target.value })}><option value="">Select…</option>{consuming.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}{mapped.has(a.id) ? ` (→ ${mapped.get(a.id)})` : ''}</option>)}</select></div>
              <div><label className="label">Facility</label><select className="input" value={map.facilityId} onChange={(e) => setMap({ ...map, facilityId: e.target.value })}><option value="">All facilities (default)</option>{facilities.map((f) => <option key={f.id} value={f.id}>{f.code}</option>)}</select></div>
              <Button className="w-full" disabled={!map.voteHeadId || !map.accountId || mapAcc.isPending} onClick={() => mapAcc.mutate()}>Map account</Button>
              {unmappedExpense.length > 0 && <p className="text-xs text-amber">Unmapped expense accounts: {unmappedExpense.map((a) => a.code).join(', ')}. Their postings show as “outside the budget”.</p>}
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
