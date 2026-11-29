'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api, BudgetDetail, BudgetRow, VoteHead } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const today = () => new Date().toISOString().slice(0, 10);

export default function Appropriations() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const budgets = useQuery({ queryKey: ['bg-budgets', companyId], enabled, queryFn: () => api<BudgetRow[]>(`/budgets?companyId=${companyId}`) });
  const heads = useQuery({ queryKey: ['bg-vote-heads', companyId], enabled, queryFn: () => api<VoteHead[]>(`/budgets/vote-heads?companyId=${companyId}`) });
  const [sel, setSel] = useState('');
  useEffect(() => {
    if (!sel && budgets.data?.length) setSel(budgets.data[0].id);
  }, [budgets.data, sel]);
  const detail = useQuery({ queryKey: ['bg-budget', sel], enabled: !!sel, queryFn: () => api<BudgetDetail>(`/budgets/${sel}`) });
  const refresh = () => ['bg-budgets', 'bg-budget', 'bg-position'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const vhCode = (id: string) => heads.data?.find((h) => h.id === id)?.code ?? id.slice(0, 8);

  const [draft, setDraft] = useState<{ fiscalYear: string; name: string; amounts: Record<string, string> }>({ fiscalYear: String(new Date().getUTCFullYear() + 1), name: '', amounts: {} });
  const create = useMutation({
    mutationFn: () =>
      api<BudgetRow>('/budgets', {
        method: 'POST',
        body: JSON.stringify({ companyId, fiscalYear: Number(draft.fiscalYear), name: draft.name, lines: Object.entries(draft.amounts).filter(([, v]) => v && Number(v) >= 0).map(([voteHeadId, amount]) => ({ voteHeadId, amount })) }),
      }),
    onSuccess: (b) => { setSel(b.id); setDraft({ ...draft, name: '', amounts: {} }); refresh(); },
  });
  const act = useMutation({ mutationFn: ({ path, body }: { path: string; body?: unknown }) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) }), onSuccess: refresh });

  const [rev, setRev] = useState<{ kind: 'SUPPLEMENTARY' | 'VIREMENT' | 'REDUCTION'; reason: string; effectiveDate: string; lines: { voteHeadId: string; amount: string }[] }>({ kind: 'VIREMENT', reason: '', effectiveDate: today(), lines: [{ voteHeadId: '', amount: '' }, { voteHeadId: '', amount: '' }] });
  const net = rev.lines.reduce((a, l) => a + (Number(l.amount) || 0), 0);
  const propose = useMutation({
    mutationFn: () => api(`/budgets/${sel}/revisions`, { method: 'POST', body: JSON.stringify({ ...rev, lines: rev.lines.filter((l) => l.voteHeadId && l.amount) }) }),
    onSuccess: () => { setRev({ ...rev, reason: '', lines: [{ voteHeadId: '', amount: '' }, { voteHeadId: '', amount: '' }] }); refresh(); },
  });
  const b = detail.data;
  const active = (heads.data ?? []).filter((h) => h.active);
  const draftTotal = Object.values(draft.amounts).reduce((a, v) => a + (Number(v) || 0), 0);
  const err = budgets.error ?? detail.error ?? create.error ?? act.error ?? propose.error;

  return (
    <>
      <PageTitle title="Appropriations" crumbs={[{ label: 'Budgets', href: '/budgets' }, { label: 'Appropriations' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-4">
          <CardHeader title="Budgets" subtitle="One live budget per fiscal year" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Year</TH><TH className="text-right">Current</TH></tr></THead>
              <tbody>
                {(budgets.data ?? []).map((x) => (
                  <TR key={x.id} className={`cursor-pointer ${x.id === sel ? 'bg-primary/[0.04]' : ''}`} onClick={() => setSel(x.id)}>
                    <TD><div className="flex items-center gap-2 font-medium">{x.fiscalYear}<StatusBadge status={x.status} /></div><div className="max-w-[160px] truncate text-xs">{x.name}</div></TD>
                    <TD className="text-right">{formatAmount(x.current, '')}{x._count.revisions ? <div className="text-xs">{x._count.revisions} revision(s)</div> : null}</TD>
                  </TR>
                ))}
                {!budgets.isLoading && !budgets.data?.length && <EmptyRow cols={2}>No budgets yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 xl:col-span-8">
          <CardHeader
            title={b ? b.name : 'Budget'}
            subtitle={b ? `${formatDate(b.startDate)} – ${formatDate(b.endDate)} · ${b.currency}${b.approvedAt ? ` · approved ${formatDate(b.approvedAt)}` : ''}` : undefined}
            action={
              b && (
                <div className="flex gap-2">
                  <StatusBadge status={b.status} />
                  {b.status === 'DRAFT' && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/budgets/${b.id}/approve` })}>Approve</Button>}
                  {b.status === 'DRAFT' && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/budgets/${b.id}/cancel`, body: { reason: 'Withdrawn by preparer' } })}>Cancel</Button>}
                  {b.status === 'APPROVED' && <Button size="sm" variant="outline" disabled={act.isPending} onClick={() => act.mutate({ path: `/budgets/${b.id}/close`, body: { reason: 'Year-end close' } })}>Close year</Button>}
                </div>
              )
            }
          />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Vote head</TH><TH className="text-right">Original</TH><TH className="text-right">Revisions</TH><TH className="text-right">Current</TH></tr></THead>
              <tbody>
                {(b?.lines ?? []).map((l) => (
                  <TR key={l.id}>
                    <TD><span className="font-medium">{l.voteHead.code}</span> <span className="text-dark-5 dark:text-dark-6">{l.voteHead.name}</span></TD>
                    <TD className="text-right">{formatAmount(l.original, '')}</TD>
                    <TD className={`text-right ${Number(l.revised) < 0 ? 'text-red' : Number(l.revised) > 0 ? 'text-green' : ''}`}>{Number(l.revised) ? formatAmount(l.revised, '') : '—'}</TD>
                    <TD className="text-right font-semibold">{formatAmount(l.current, '')}</TD>
                  </TR>
                ))}
                {b && !b.lines.length && <EmptyRow cols={4}>No appropriations.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>

      {b && (
        <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
          <Card className="col-span-12 xl:col-span-8">
            <CardHeader title="Revisions" subtitle="Maker-checker. A reduction or virement cannot take a vote head below what is already committed or spent." />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>No.</TH><TH>Kind</TH><TH>Lines</TH><TH>Reason</TH><TH /></tr></THead>
                <tbody>
                  {b.revisions.map((r) => (
                    <TR key={r.id}>
                      <TD className="font-medium">{r.revNo}<div className="text-xs">{formatDate(r.effectiveDate)}</div></TD>
                      <TD className="space-y-1"><StatusBadge status={r.kind} label={r.kind.toLowerCase()} /><div><StatusBadge status={r.status} /></div></TD>
                      <TD className="whitespace-normal text-xs">{r.lines.map((l) => <div key={l.voteHeadId}>{vhCode(l.voteHeadId)} <span className={Number(l.amount) < 0 ? 'text-red' : 'text-green'}>{formatAmount(l.amount, '')}</span></div>)}</TD>
                      <TD className="max-w-[220px] whitespace-normal text-xs">{r.reason}{r.rejectReason ? <div className="text-red">Rejected: {r.rejectReason}</div> : null}</TD>
                      <TD className="space-y-1 text-right">
                        {r.status === 'DRAFT' && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/budgets/revisions/${r.id}/approve` })}>Approve</Button>}
                        {r.status === 'DRAFT' && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/budgets/revisions/${r.id}/reject`, body: { reason: 'Not supported' } })}>Reject</Button>}
                      </TD>
                    </TR>
                  ))}
                  {!b.revisions.length && <EmptyRow cols={5}>No revisions.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card className="col-span-12 xl:col-span-4">
            <CardHeader title="Propose a revision" />
            <CardBody className="space-y-3">
              {b.status !== 'APPROVED' ? <p className="text-sm">Only an approved budget can be revised.</p> : (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div><label className="label">Kind</label><select className="input" value={rev.kind} onChange={(e) => setRev({ ...rev, kind: e.target.value as typeof rev.kind })}><option value="VIREMENT">Virement</option><option value="SUPPLEMENTARY">Supplementary</option><option value="REDUCTION">Reduction</option></select></div>
                    <div><label className="label">Effective</label><input type="date" className="input" value={rev.effectiveDate} onChange={(e) => setRev({ ...rev, effectiveDate: e.target.value })} /></div>
                  </div>
                  {rev.lines.map((l, i) => (
                    <div key={i} className="flex gap-2">
                      <select className="input" value={l.voteHeadId} onChange={(e) => setRev({ ...rev, lines: rev.lines.map((x, j) => (j === i ? { ...x, voteHeadId: e.target.value } : x)) })}><option value="">Vote head…</option>{active.map((h) => <option key={h.id} value={h.id}>{h.code}</option>)}</select>
                      <input className="input w-36" placeholder="± amount" value={l.amount} onChange={(e) => setRev({ ...rev, lines: rev.lines.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)) })} />
                      <button aria-label="Remove line" className="text-dark-5 hover:text-red" onClick={() => setRev({ ...rev, lines: rev.lines.filter((_, j) => j !== i) })}><Trash2 size={16} /></button>
                    </div>
                  ))}
                  <button className="flex items-center gap-1 text-sm text-primary" onClick={() => setRev({ ...rev, lines: [...rev.lines, { voteHeadId: '', amount: '' }] })}><Plus size={14} /> Add line</button>
                  {rev.kind === 'VIREMENT' && <p className={`text-xs ${net === 0 ? 'text-green' : 'text-red'}`}>Net {formatAmount(net.toFixed(2), '')} (a virement must net to zero)</p>}
                  <div><label className="label">Reason</label><input className="input" value={rev.reason} onChange={(e) => setRev({ ...rev, reason: e.target.value })} /></div>
                  <Button className="w-full" disabled={!rev.reason || propose.isPending} onClick={() => propose.mutate()}>Submit for approval</Button>
                </>
              )}
            </CardBody>
          </Card>
        </div>
      )}

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Prepare a new budget" subtitle={`Total ${formatAmount(draftTotal.toFixed(2))} · approved by someone else within their BUDGET approval limit`} />
        <CardBody className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div><label className="label">Fiscal year</label><input className="input" value={draft.fiscalYear} onChange={(e) => setDraft({ ...draft, fiscalYear: e.target.value })} /></div>
            <div className="sm:col-span-2"><label className="label">Name</label><input className="input" placeholder={`FY${draft.fiscalYear} operating and capital budget`} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {active.map((h) => (
              <div key={h.id}>
                <label className="label">{h.code} <span className="font-normal text-dark-5">{h.name}</span></label>
                <input className="input" placeholder="0.00" value={draft.amounts[h.id] ?? ''} onChange={(e) => setDraft({ ...draft, amounts: { ...draft.amounts, [h.id]: e.target.value } })} />
              </div>
            ))}
          </div>
          <Button disabled={!draft.name || !draftTotal || create.isPending} onClick={() => create.mutate()}>Save draft budget</Button>
        </CardBody>
      </Card>
    </>
  );
}
