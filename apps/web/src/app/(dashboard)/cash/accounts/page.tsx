'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Account, api, BankAccountRow, RulesResponse } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

const KIND_HELP: Record<string, string> = {
  REFERENCE: 'Same amount and a shared reference (EFT number, cheque number, run number) within the window',
  GROUP: 'One bank line equal to several ledger lines sharing a reference (bulk payment run), or the reverse',
  AMOUNT_DATE: 'Same amount within the window and no other candidate; usually left for a person to confirm',
  BANK_CHARGE: 'Statement text contains a keyword: drafts a bank entry against the chosen account for approval',
};

export default function BankAccountsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const banks = useQuery({ queryKey: ['cash-banks', companyId], enabled, queryFn: () => api<BankAccountRow[]>(`/cash/bank-accounts?companyId=${companyId}`) });
  const cands = useQuery({ queryKey: ['cash-bank-candidates', companyId], enabled, queryFn: () => api<{ id: string; code: string; name: string }[]>(`/cash/bank-accounts/candidates?companyId=${companyId}`) });
  const rules = useQuery({ queryKey: ['cash-rules', companyId], enabled, queryFn: () => api<RulesResponse>(`/cash/rules?companyId=${companyId}`) });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const [b, setB] = useState({ accountId: '', code: '', name: '', kind: 'BANK', bankName: '', accountNoLast4: '', staleDays: '30' });
  const [r, setR] = useState({ name: '', kind: 'BANK_CHARGE', bankAccountId: '', priority: '10', dateWindowDays: '5', keywords: '', offsetAccountId: '', autoConfirm: true });
  const refresh = () => ['cash-banks', 'cash-bank-candidates', 'cash-rules', 'cash-position'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const addBank = useMutation({
    mutationFn: () => api('/cash/bank-accounts', { method: 'POST', body: JSON.stringify({ companyId, accountId: b.accountId, code: b.code, name: b.name, kind: b.kind, bankName: b.bankName || undefined, accountNoLast4: b.accountNoLast4 || undefined, staleDays: Number(b.staleDays) || undefined }) }),
    onSuccess: () => { setB({ accountId: '', code: '', name: '', kind: 'BANK', bankName: '', accountNoLast4: '', staleDays: '30' }); refresh(); },
  });
  const toggle = useMutation({ mutationFn: (x: { id: string; active: boolean }) => api(`/cash/bank-accounts/${x.id}`, { method: 'PATCH', body: JSON.stringify({ active: x.active }) }), onSuccess: refresh });
  const addRule = useMutation({
    mutationFn: () =>
      api('/cash/rules', {
        method: 'POST',
        body: JSON.stringify({ companyId, name: r.name, kind: r.kind, bankAccountId: r.bankAccountId || undefined, priority: Number(r.priority), dateWindowDays: Number(r.dateWindowDays), ...(r.kind === 'BANK_CHARGE' ? { keywords: r.keywords, offsetAccountId: r.offsetAccountId } : { autoConfirm: r.autoConfirm }) }),
      }),
    onSuccess: () => { setR({ ...r, name: '', keywords: '' }); refresh(); },
  });
  const deact = useMutation({ mutationFn: (id: string) => api(`/cash/rules/${id}/deactivate`, { method: 'POST' }), onSuccess: refresh });
  const offsets = (accounts.data ?? []).filter((a) => a.active && a.isPostable && (a.controlType === 'NONE' || a.controlType === 'SUSPENSE'));
  const acct = (id: string | null) => accounts.data?.find((a) => a.id === id);
  const err = banks.error ?? rules.error ?? addBank.error ?? addRule.error ?? toggle.error ?? deact.error;

  return (
    <>
      <PageTitle title="Bank accounts & rules" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Bank accounts & rules' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Bank accounts" subtitle="Each is tied to one GL account of control type BANK; only the last four digits of the account number are kept" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Account</TH><TH>Kind</TH><TH>Bank</TH><TH>GL account</TH><TH className="text-right">Stale after</TH><TH>Status</TH></tr></THead>
              <tbody>
                {(banks.data ?? []).map((x) => (
                  <TR key={x.id}>
                    <TD className="font-medium text-dark dark:text-white">{x.name}<div className="text-xs font-normal">{x.code} · {x.currency}</div></TD>
                    <TD>{x.kind}</TD>
                    <TD>{x.bankName ?? '—'}{x.accountNoLast4 && <div className="text-xs">…{x.accountNoLast4}</div>}</TD>
                    <TD>{x.account?.code} {x.account?.name}</TD>
                    <TD className="text-right">{x.staleDays} days</TD>
                    <TD><button className="text-left" onClick={() => toggle.mutate({ id: x.id, active: !x.active })} title="Toggle active"><StatusBadge status={x.active ? 'OPEN' : 'CLOSED'} label={x.active ? 'Active' : 'Inactive'} /></button></TD>
                  </TR>
                ))}
                {!banks.isLoading && !banks.data?.length && <EmptyRow cols={6}>No bank accounts registered.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Register an account" subtitle="Needs cash:approve" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">GL bank account</label><select className="input" value={b.accountId} onChange={(e) => setB({ ...b, accountId: e.target.value })}><option value="">Select…</option>{(cands.data ?? []).map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Code</label><input className="input" placeholder="EQ-OPS" value={b.code} onChange={(e) => setB({ ...b, code: e.target.value.toUpperCase() })} /></div>
              <div><label className="label">Kind</label><select className="input" value={b.kind} onChange={(e) => setB({ ...b, kind: e.target.value })}>{['BANK', 'MPESA', 'CASH', 'CARD'].map((k) => <option key={k}>{k}</option>)}</select></div>
            </div>
            <div><label className="label">Name</label><input className="input" value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Bank</label><input className="input" value={b.bankName} onChange={(e) => setB({ ...b, bankName: e.target.value })} /></div>
              <div><label className="label">Last 4 digits</label><input className="input" maxLength={4} value={b.accountNoLast4} onChange={(e) => setB({ ...b, accountNoLast4: e.target.value })} /></div>
            </div>
            <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={!b.accountId || b.code.length < 2 || b.name.length < 2 || addBank.isPending} onClick={() => addBank.mutate()}>Register account</Button>
          </CardBody>
        </Card>

        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Matching rules" subtitle={rules.data?.defaultsInUse ? 'No matching rules configured: the defaults below are used (reference 7 days, group 7 days, amount/date 3 days to confirm)' : 'Run in priority order; amounts must always agree exactly'} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Rule</TH><TH>Kind</TH><TH>Applies to</TH><TH>Window</TH><TH>Outcome</TH><TH /></tr></THead>
              <tbody>
                {(rules.data?.rules ?? []).map((x) => (
                  <TR key={x.id} className={x.active ? '' : 'opacity-60'}>
                    <TD className="font-medium text-dark dark:text-white">{x.name}<div className="text-xs font-normal">priority {x.priority}{x.keywords ? ` · ${x.keywords.split('|').join(', ')}` : ''}</div></TD>
                    <TD><StatusBadge status={x.kind} /></TD>
                    <TD>{x.bankAccountId ? banks.data?.find((bb) => bb.id === x.bankAccountId)?.code : 'All accounts'}</TD>
                    <TD>{x.kind === 'BANK_CHARGE' ? '—' : `${x.dateWindowDays} days`}</TD>
                    <TD className="text-xs">{x.kind === 'BANK_CHARGE' ? `Draft entry to ${acct(x.offsetAccountId)?.code ?? ''} ${acct(x.offsetAccountId)?.name ?? ''}` : x.autoConfirm ? 'Matched' : 'Suggested'}</TD>
                    <TD className="text-right">{x.active ? <Button size="sm" variant="ghost" onClick={() => deact.mutate(x.id)}>Deactivate</Button> : <span className="text-xs">inactive</span>}</TD>
                  </TR>
                ))}
                {rules.data?.defaultsInUse && rules.data.defaults.map((x) => (
                  <TR key={x.kind} className="text-dark-5">
                    <TD>{x.name}<div className="text-xs">default</div></TD><TD><StatusBadge status={x.kind} /></TD><TD>All accounts</TD><TD>{x.dateWindowDays} days</TD><TD className="text-xs">{x.autoConfirm ? 'Matched' : 'Suggested'}</TD><TD />
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Add a rule" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">Kind</label><select className="input" value={r.kind} onChange={(e) => setR({ ...r, kind: e.target.value })}>{Object.keys(KIND_HELP).map((k) => <option key={k} value={k}>{k.replace('_', ' ').toLowerCase()}</option>)}</select><p className="mt-1 text-xs">{KIND_HELP[r.kind]}</p></div>
            <div><label className="label">Name</label><input className="input" placeholder="Bank ledger fees" value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Account</label><select className="input" value={r.bankAccountId} onChange={(e) => setR({ ...r, bankAccountId: e.target.value })}><option value="">All</option>{(banks.data ?? []).map((x) => <option key={x.id} value={x.id}>{x.code}</option>)}</select></div>
              <div><label className="label">Priority</label><input className="input" value={r.priority} onChange={(e) => setR({ ...r, priority: e.target.value })} /></div>
            </div>
            {r.kind === 'BANK_CHARGE' ? (
              <>
                <div><label className="label">Keywords (separate with |)</label><input className="input" placeholder="LEDGER FEE|EXCISE DUTY|SMS CHARGE" value={r.keywords} onChange={(e) => setR({ ...r, keywords: e.target.value })} /></div>
                <div><label className="label">Post against</label><select className="input" value={r.offsetAccountId} onChange={(e) => setR({ ...r, offsetAccountId: e.target.value })}><option value="">Select…</option>{offsets.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></div>
              </>
            ) : (
              <div className="grid grid-cols-2 items-end gap-3">
                <div><label className="label">Date window (days)</label><input className="input" value={r.dateWindowDays} onChange={(e) => setR({ ...r, dateWindowDays: e.target.value })} /></div>
                <label className="flex items-center gap-2 pb-2.5 text-sm"><input type="checkbox" checked={r.autoConfirm} onChange={(e) => setR({ ...r, autoConfirm: e.target.checked })} />Match without asking</label>
              </div>
            )}
            <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={r.name.length < 2 || (r.kind === 'BANK_CHARGE' && (!r.keywords || !r.offsetAccountId)) || addRule.isPending} onClick={() => addRule.mutate()}>Add rule</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
