'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ReconRegister } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount } from '@/lib/utils';

type Draft = { frequency: string; preparerId: string; reviewerId: string; active: boolean };

export default function ReconRegisterPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['recon-register', companyId], enabled: !!companyId, queryFn: () => api<ReconRegister>(`/governance/recon/register?companyId=${companyId}`) });
  const [edit, setEdit] = useState<Record<string, Draft>>({});
  const save = useMutation({
    mutationFn: (x: { accountId: string } & Draft) => api('/governance/recon/register', { method: 'POST', body: JSON.stringify({ companyId, ...x }) }),
    onSuccess: (_r, x) => { const n = { ...edit }; delete n[x.accountId]; setEdit(n); qc.invalidateQueries({ queryKey: ['recon-register'] }); qc.invalidateQueries({ queryKey: ['recon-period'] }); },
  });
  const people = q.data?.people ?? [];
  return (
    <>
      <PageTitle title="Reconciliation register" crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Account reconciliations', href: '/close/reconciliations' }, { label: 'Register' }]} />
      {q.error || save.error ? <div className="mb-4"><ErrorNotice error={q.error ?? save.error} /></div> : null}
      <Card>
        <CardHeader title="Who reconciles each balance sheet account" subtitle={q.data?.canManage ? 'Name a preparer and a different reviewer for each account, and how often it is reconciled.' : 'Set by the finance controller (period:manage).'} />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Account</TH><TH className="text-right">Balance</TH><TH>Frequency</TH><TH>Preparer</TH><TH>Reviewer</TH><TH>Active</TH><TH></TH></tr></THead>
            <tbody>
              {q.data?.accounts.map((a) => {
                const d = edit[a.accountId];
                const e = a.entry;
                return (
                  <TR key={a.accountId} data-testid={`register-row-${a.code}`}>
                    <TD className="font-medium text-dark dark:text-white">{a.code} {a.name}{!a.accountActive ? <span className="ml-2 text-xs text-dark-5">inactive</span> : null}</TD>
                    <TD className="text-right tabular-nums">{formatAmount(a.balance, '')}</TD>
                    {d ? (
                      <>
                        <TD>
                          <select className="input h-9 w-auto py-1" aria-label="Frequency" value={d.frequency} onChange={(x) => setEdit({ ...edit, [a.accountId]: { ...d, frequency: x.target.value } })}>
                            {['MONTHLY', 'QUARTERLY', 'ANNUAL'].map((f) => <option key={f} value={f}>{f.toLowerCase()}</option>)}
                          </select>
                        </TD>
                        <TD><PersonSelect label="Preparer" people={people} value={d.preparerId} onChange={(v) => setEdit({ ...edit, [a.accountId]: { ...d, preparerId: v } })} /></TD>
                        <TD><PersonSelect label="Reviewer" people={people} value={d.reviewerId} onChange={(v) => setEdit({ ...edit, [a.accountId]: { ...d, reviewerId: v } })} /></TD>
                        <TD><input type="checkbox" aria-label="Active" checked={d.active} onChange={(x) => setEdit({ ...edit, [a.accountId]: { ...d, active: x.target.checked } })} /></TD>
                        <TD className="whitespace-nowrap text-right">
                          <Button size="sm" disabled={save.isPending || !d.preparerId || !d.reviewerId || d.preparerId === d.reviewerId} onClick={() => save.mutate({ accountId: a.accountId, ...d })}>Save</Button>
                          <Button size="sm" variant="ghost" onClick={() => { const n = { ...edit }; delete n[a.accountId]; setEdit(n); }}>Cancel</Button>
                        </TD>
                      </>
                    ) : (
                      <>
                        <TD>{e ? e.frequency.toLowerCase() : '—'}</TD>
                        <TD>{e?.preparer.name ?? '—'}</TD>
                        <TD>{e?.reviewer.name ?? '—'}</TD>
                        <TD>{e ? (e.active ? 'Yes' : 'No') : '—'}</TD>
                        <TD className="text-right">
                          {q.data?.canManage ? <Button size="sm" variant="outline" onClick={() => setEdit({ ...edit, [a.accountId]: { frequency: e?.frequency ?? 'MONTHLY', preparerId: e?.preparer.id ?? '', reviewerId: e?.reviewer.id ?? '', active: e?.active ?? true } })}>{e ? 'Change' : 'Add'}</Button> : null}
                        </TD>
                      </>
                    )}
                  </TR>
                );
              })}
              {!q.data?.accounts.length && <EmptyRow cols={7}>{q.isLoading ? 'Loading…' : 'No balance sheet accounts.'}</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}

function PersonSelect({ label, people, value, onChange }: { label: string; people: { id: string; name: string | null }[]; value: string; onChange: (v: string) => void }) {
  return (
    <select className="input h-9 w-auto py-1" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Choose…</option>
      {people.map((p) => <option key={p.id} value={p.id}>{p.name ?? p.id.slice(0, 8)}</option>)}
    </select>
  );
}
