'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link2, WandSparkles } from 'lucide-react';
import { Account, api, BankAccountRow, MatchRow, Workbench } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** Sum 4-dp decimal strings exactly, in ten-thousandths (amounts here stay well inside Number's integer range). */
const sum4 = (xs: string[]) => {
  const t = xs.reduce((a, x) => a + Math.round(Number(x) * 10000), 0);
  return { units: t, text: (t / 10000).toFixed(2) };
};

function Reconcile() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const params = useSearchParams();
  const enabled = !!companyId;
  const banks = useQuery({ queryKey: ['cash-banks', companyId], enabled, queryFn: () => api<BankAccountRow[]>(`/cash/bank-accounts?companyId=${companyId}`) });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const [bankId, setBankId] = useState(params.get('account') ?? '');
  useEffect(() => {
    if (!bankId && banks.data?.length) setBankId(banks.data.find((b) => b.active)?.id ?? banks.data[0].id);
  }, [banks.data, bankId]);
  const wb = useQuery({ queryKey: ['cash-workbench', bankId], enabled: !!bankId, queryFn: () => api<Workbench>(`/cash/bank-accounts/${bankId}/workbench`) });
  const recent = useQuery({ queryKey: ['cash-matches', bankId], enabled: !!bankId, queryFn: () => api<MatchRow[]>(`/cash/bank-accounts/${bankId}/matches?status=CONFIRMED`) });
  const [selS, setSelS] = useState<Set<string>>(new Set());
  const [selG, setSelG] = useState<Set<string>>(new Set());
  const [entry, setEntry] = useState({ offsetAccountId: '', description: '' });
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { setSelS(new Set()); setSelG(new Set()); }, [bankId]);

  const refresh = () => {
    setSelS(new Set());
    setSelG(new Set());
    ['cash-workbench', 'cash-matches', 'cash-position', 'cash-exceptions', 'cash-statements', 'cash-entries'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  };
  const post = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api<Record<string, unknown>>(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const auto = useMutation({
    mutationFn: () => api<{ confirmed: number; proposed: number; bankEntriesDrafted: number }>(`/cash/bank-accounts/${bankId}/auto-match`, { method: 'POST' }),
    onSuccess: (r) => { setNote(`${r.confirmed} matched, ${r.proposed} suggested, ${r.bankEntriesDrafted} bank entries drafted`); refresh(); },
  });

  const w = wb.data;
  const sl = w?.statementLines ?? [];
  const gl = w?.glLines ?? [];
  const sSum = useMemo(() => sum4(sl.filter((l) => selS.has(l.id)).map((l) => l.amount)), [sl, selS]);
  const gSum = useMemo(() => sum4(gl.filter((l) => selG.has(l.id)).map((l) => l.amount)), [gl, selG]);
  const balanced = sSum.units === gSum.units && selS.size + selG.size > 0;
  const allBefore = selG.size > 0 && selS.size === 0 && gl.filter((g) => selG.has(g.id)).every((g) => g.beforeStatements);
  const offsets = (accounts.data ?? []).filter((a) => a.active && a.isPostable && (a.controlType === 'NONE' || a.controlType === 'SUSPENSE'));
  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, id: string) => { const n = new Set(set); if (n.has(id)) n.delete(id); else n.add(id); setter(n); };
  const err = banks.error ?? wb.error ?? post.error ?? auto.error ?? recent.error;
  const bank = banks.data?.find((b) => b.id === bankId);

  return (
    <>
      <PageTitle
        title="Reconcile"
        crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Reconcile' }]}
        action={
          <div className="flex items-center gap-2">
            <select className="input w-auto min-w-[240px]" value={bankId} onChange={(e) => setBankId(e.target.value)}>{(banks.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select>
            <Button disabled={!bankId || auto.isPending} onClick={() => auto.mutate()}><WandSparkles size={16} />Auto-match</Button>
          </div>
        }
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {note && <div className="mb-4 rounded-lg bg-primary-soft px-4 py-3 text-sm text-primary">{note}</div>}

      {!!w?.proposals.length && (
        <Card className="mb-4 2xl:mb-7">
          <CardHeader title="Suggested matches" subtitle="Same amount within the date window and nothing else that fits; confirm or reject each" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Statement</TH><TH>Ledger</TH><TH className="text-right">Amount</TH><TH /></tr></THead>
              <tbody>
                {w.proposals.map((p) => (
                  <TR key={p.id}>
                    <TD className="whitespace-normal">{p.statementLines.map((l) => <div key={l.id}>{formatDate(l.txnDate)} · {l.description}{l.reference ? ` · ${l.reference}` : ''}</div>)}</TD>
                    <TD className="whitespace-normal">{p.glLines.map((g) => <div key={g.id}>{formatDate(g.date)} · {g.journalNo} {g.description}</div>)}</TD>
                    <TD className="text-right font-medium">{formatAmount(p.total, '')}</TD>
                    <TD className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" disabled={post.isPending} onClick={() => post.mutate({ path: `/cash/matches/${p.id}/confirm` })}>Confirm</Button>
                        <Button size="sm" variant="ghost" disabled={post.isPending} onClick={() => post.mutate({ path: `/cash/matches/${p.id}/reject`, body: { reason: 'Not the same transaction' } })}>Reject</Button>
                      </div>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      )}

      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-6">
          <CardHeader title="Bank statement: not yet matched" subtitle={`${sl.length} lines${w?.lastApprovedAsOf ? ` · reconciled to ${formatDate(w.lastApprovedAsOf)}` : ''}`} />
          <div className="mt-4 max-h-[460px] overflow-y-auto">
            <Table>
              <THead><tr><TH className="w-8" /><TH>Date</TH><TH>Description</TH><TH className="text-right">Amount</TH></tr></THead>
              <tbody>
                {sl.map((l) => (
                  <TR key={l.id} className="cursor-pointer" onClick={() => toggle(selS, setSelS, l.id)}>
                    <TD><input type="checkbox" readOnly checked={selS.has(l.id)} aria-label="Select statement line" /></TD>
                    <TD>{formatDate(l.txnDate)}</TD>
                    <TD className="max-w-[300px] whitespace-normal">{l.description}{l.reference ? <div className="text-xs">{l.reference}</div> : null}</TD>
                    <TD className={`text-right font-medium ${Number(l.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(l.amount, '')}</TD>
                  </TR>
                ))}
                {!wb.isLoading && !sl.length && <EmptyRow cols={4}>Every statement line is matched.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-6">
          <CardHeader title="Ledger: not yet through the bank" subtitle={`${gl.length} GL lines on ${bank?.account?.code ?? 'the bank account'}`} />
          <div className="mt-4 max-h-[460px] overflow-y-auto">
            <Table>
              <THead><tr><TH className="w-8" /><TH>Date</TH><TH>Journal</TH><TH className="text-right">Amount</TH></tr></THead>
              <tbody>
                {gl.map((g) => (
                  <TR key={g.id} className="cursor-pointer" onClick={() => toggle(selG, setSelG, g.id)}>
                    <TD><input type="checkbox" readOnly checked={selG.has(g.id)} aria-label="Select ledger line" /></TD>
                    <TD>{formatDate(g.date)}{g.beforeStatements && <div className="text-xs text-amber">before statements</div>}</TD>
                    <TD className="max-w-[300px] whitespace-normal">{g.description}<div className="text-xs">{g.journalNo}{g.sourceEntityType ? ` · ${g.sourceEntityType.replace(/_/g, ' ')}` : ''}</div></TD>
                    <TD className={`text-right font-medium ${Number(g.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(g.amount, '')}</TD>
                  </TR>
                ))}
                {!wb.isLoading && !gl.length && <EmptyRow cols={4}>Every ledger line is through the bank.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardBody className="flex flex-wrap items-end gap-4">
          <div className="text-sm"><span className="block text-xs">Statement selected</span><span className="font-semibold text-dark dark:text-white">{formatAmount(sSum.text, '')}</span> ({selS.size})</div>
          <div className="text-sm"><span className="block text-xs">Ledger selected</span><span className="font-semibold text-dark dark:text-white">{formatAmount(gSum.text, '')}</span> ({selG.size})</div>
          <div className="text-sm"><span className="block text-xs">Difference</span><span className={`font-semibold ${balanced || !(selS.size + selG.size) ? 'text-green' : 'text-red'}`}>{formatAmount(((sSum.units - gSum.units) / 10000).toFixed(2), '')}</span></div>
          <Button disabled={!balanced || post.isPending} onClick={() => post.mutate({ path: `/cash/bank-accounts/${bankId}/matches`, body: { statementLineIds: [...selS], glLineIds: [...selG] } })}><Link2 size={16} />Match selected</Button>
          {allBefore && <Button variant="outline" disabled={post.isPending} onClick={() => post.mutate({ path: `/cash/bank-accounts/${bankId}/opening-clearance`, body: { glLineIds: [...selG] } })}>Clear as opening items</Button>}
          <div className="ml-auto flex flex-wrap items-end gap-2">
            <div><label className="label">Record bank item against</label><select className="input w-[220px]" value={entry.offsetAccountId} onChange={(e) => setEntry({ ...entry, offsetAccountId: e.target.value })}><option value="">Account…</option>{offsets.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></div>
            <div><label className="label">Description</label><input className="input w-[220px]" placeholder="e.g. Bank charges November" value={entry.description} onChange={(e) => setEntry({ ...entry, description: e.target.value })} /></div>
            <Button variant="outline" disabled={!selS.size || selG.size > 0 || !entry.offsetAccountId || entry.description.length < 3 || post.isPending} onClick={() => post.mutate({ path: '/cash/bank-entries', body: { bankAccountId: bankId, statementLineIds: [...selS], offsetAccountId: entry.offsetAccountId, description: entry.description } })}>Draft bank entry</Button>
          </div>
        </CardBody>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Recent matches" subtitle="A match can be undone until a reconciliation that covers it is approved" />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Cleared</TH><TH>How</TH><TH>Statement</TH><TH>Ledger</TH><TH className="text-right">Amount</TH><TH /></tr></THead>
            <tbody>
              {(recent.data ?? []).slice(0, 25).map((m) => (
                <TR key={m.id}>
                  <TD>{formatDate(m.clearedOn)}</TD>
                  <TD><StatusBadge status={m.kind} />{m.matchKey && <div className="mt-0.5 text-xs">{m.matchKey}</div>}</TD>
                  <TD className="max-w-[260px] whitespace-normal text-xs">{m.statementLines.map((l) => <div key={l.id}>{l.description}</div>)}{!m.statementLines.length && '—'}</TD>
                  <TD className="max-w-[260px] whitespace-normal text-xs">{m.glLines.map((g) => <div key={g.id}>{g.journalNo} {g.description}</div>)}</TD>
                  <TD className="text-right">{formatAmount(m.kind === 'OPENING' ? m.glTotal : m.statementTotal, '')}</TD>
                  <TD className="text-right">{(!w?.lastApprovedAsOf || m.clearedOn > w.lastApprovedAsOf) && <Button size="sm" variant="ghost" disabled={post.isPending} onClick={() => post.mutate({ path: `/cash/matches/${m.id}/unmatch`, body: { reason: 'Matched in error' } })}>Undo</Button>}</TD>
                </TR>
              ))}
              {!recent.isLoading && !recent.data?.length && <EmptyRow cols={6}>No matches yet.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}

export default function ReconcilePage() {
  return <Suspense><Reconcile /></Suspense>;
}
