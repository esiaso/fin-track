'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play } from 'lucide-react';
import { AllocationRuleRow, AllocationRunDetail, AllocationRunRow, api, Payer, VoteHead } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const METHOD_ORDER = ['PERCENTAGE', 'FIXED', 'PRIORITY', 'MANUAL', 'CLAWBACK'];
const blankRule = { voteHeadId: '', name: '', method: 'PERCENTAGE' as 'PERCENTAGE' | 'FIXED' | 'PRIORITY', priority: '100', pct: '', capAmount: '', payerId: '', serviceLine: '', effectiveFrom: `${new Date().getUTCFullYear()}-01-01` };

export default function Allocations() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const rules = useQuery({ queryKey: ['bg-rules', companyId], enabled, queryFn: () => api<AllocationRuleRow[]>(`/budgets/allocation-rules?companyId=${companyId}`) });
  const runs = useQuery({ queryKey: ['bg-runs', companyId], enabled, queryFn: () => api<AllocationRunRow[]>(`/budgets/allocation-runs?companyId=${companyId}`) });
  const heads = useQuery({ queryKey: ['bg-vote-heads', companyId], enabled, queryFn: () => api<VoteHead[]>(`/budgets/vote-heads?companyId=${companyId}`) });
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const [sel, setSel] = useState('');
  useEffect(() => {
    if (!sel && runs.data?.length) setSel(runs.data[0].id);
  }, [runs.data, sel]);
  const run = useQuery({ queryKey: ['bg-run', sel], enabled: !!sel, queryFn: () => api<AllocationRunDetail>(`/budgets/allocation-runs/${sel}`) });
  const refresh = () => ['bg-rules', 'bg-runs', 'bg-run', 'bg-position'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const [rule, setRule] = useState(blankRule);
  const [manual, setManual] = useState({ voteHeadId: '', amount: '', note: '' });

  const addRule = useMutation({
    mutationFn: () =>
      api('/budgets/allocation-rules', {
        method: 'POST',
        body: JSON.stringify({
          companyId, voteHeadId: rule.voteHeadId, name: rule.name, method: rule.method, priority: Number(rule.priority) || 100, effectiveFrom: rule.effectiveFrom,
          pct: rule.method === 'PERCENTAGE' ? rule.pct : undefined, capAmount: rule.capAmount || undefined, payerId: rule.payerId || undefined, serviceLine: rule.serviceLine || undefined,
        }),
      }),
    onSuccess: () => { setRule(blankRule); refresh(); },
  });
  const deactivate = useMutation({ mutationFn: (id: string) => api(`/budgets/allocation-rules/${id}/deactivate`, { method: 'POST', body: JSON.stringify({ reason: 'Retired' }) }), onSuccess: refresh });
  const prepare = useMutation({ mutationFn: () => api<AllocationRunRow>('/budgets/allocation-runs', { method: 'POST', body: JSON.stringify({ companyId }) }), onSuccess: (r) => { setSel(r.id); refresh(); } });
  const act = useMutation({ mutationFn: ({ path, body }: { path: string; body?: unknown }) => api(`/budgets/allocation-runs/${sel}/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }), onSuccess: refresh });
  const addManual = useMutation({ mutationFn: () => api(`/budgets/allocation-runs/${sel}/manual-lines`, { method: 'POST', body: JSON.stringify(manual) }), onSuccess: () => { setManual({ voteHeadId: '', amount: '', note: '' }); refresh(); } });
  const payerName = (id: string | null) => (id ? (payers.data?.find((p) => p.id === id)?.code ?? '?') : null);
  const r = run.data;
  const err = rules.error ?? runs.error ?? run.error ?? addRule.error ?? deactivate.error ?? prepare.error ?? act.error ?? addManual.error;
  const scope = (x: AllocationRuleRow) => [payerName(x.payerId), x.serviceLine].filter(Boolean).join(' · ') || 'All receipts';
  const param = (x: AllocationRuleRow) => (x.method === 'PERCENTAGE' ? `${(Number(x.pct) * 100).toFixed(2).replace(/\.00$/, '')}%` : x.method === 'FIXED' ? formatAmount(x.capAmount, '') : x.capAmount ? `up to ${formatAmount(x.capAmount, '')}` : 'unfunded budget');

  return (
    <>
      <PageTitle
        title="Receipt allocations"
        crumbs={[{ label: 'Budgets', href: '/budgets' }, { label: 'Receipt allocations' }]}
        action={<Button disabled={!enabled || prepare.isPending} onClick={() => prepare.mutate()}><Play size={16} />{prepare.isPending ? 'Preparing…' : 'Prepare run'}</Button>}
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Allocation rules" subtitle="Applied to cash matched to invoice lines: restricted rules first, then fixed and priority, then percentages of what is left" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Order</TH><TH>Rule</TH><TH>Method</TH><TH>Restricted to</TH><TH className="text-right">Parameter</TH><TH>Vote head</TH><TH /></tr></THead>
              <tbody>
                {(rules.data ?? []).map((x) => (
                  <TR key={x.id} className={x.active ? '' : 'opacity-50'}>
                    <TD>{x.payerId || x.serviceLine ? '1' : x.method === 'PERCENTAGE' ? '3' : '2'}·{x.priority}</TD>
                    <TD className="font-medium">{x.name}<div className="text-xs font-normal">from {formatDate(x.effectiveFrom)}</div></TD>
                    <TD><StatusBadge status={x.method} label={x.method.toLowerCase()} /></TD>
                    <TD>{scope(x)}</TD>
                    <TD className="text-right">{param(x)}</TD>
                    <TD>{x.voteHead.code}</TD>
                    <TD className="text-right">{x.active && <Button size="sm" variant="ghost" disabled={deactivate.isPending} onClick={() => deactivate.mutate(x.id)}>Retire</Button>}</TD>
                  </TR>
                ))}
                {!rules.isLoading && !rules.data?.length && <EmptyRow cols={7}>No rules: everything stays unallocated until assigned manually.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 lg:col-span-6 2xl:col-span-4">
          <CardHeader title="New rule" />
          <CardBody className="space-y-3">
            <div><label className="label">Vote head</label><select className="input" value={rule.voteHeadId} onChange={(e) => setRule({ ...rule, voteHeadId: e.target.value })}><option value="">Select…</option>{(heads.data ?? []).filter((h) => h.active).map((h) => <option key={h.id} value={h.id}>{h.code} · {h.name}</option>)}</select></div>
            <div><label className="label">Name</label><input className="input" value={rule.name} onChange={(e) => setRule({ ...rule, name: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Method</label><select className="input" value={rule.method} onChange={(e) => setRule({ ...rule, method: e.target.value as typeof rule.method })}><option value="PERCENTAGE">Percentage</option><option value="FIXED">Fixed amount</option><option value="PRIORITY">Priority</option></select></div>
              <div><label className="label">Priority</label><input className="input" value={rule.priority} onChange={(e) => setRule({ ...rule, priority: e.target.value })} /></div>
            </div>
            {rule.method === 'PERCENTAGE' ? (
              <div><label className="label">Share (0–1)</label><input className="input" placeholder="0.3" value={rule.pct} onChange={(e) => setRule({ ...rule, pct: e.target.value })} /></div>
            ) : (
              <div><label className="label">{rule.method === 'FIXED' ? 'Amount per run' : 'Cap per run (optional)'}</label><input className="input" value={rule.capAmount} onChange={(e) => setRule({ ...rule, capAmount: e.target.value })} /></div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Payer only</label><select className="input" value={rule.payerId} onChange={(e) => setRule({ ...rule, payerId: e.target.value })}><option value="">Any</option>{(payers.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.code}</option>)}</select></div>
              <div><label className="label">Service line</label><input className="input" placeholder="Any" value={rule.serviceLine} onChange={(e) => setRule({ ...rule, serviceLine: e.target.value.toUpperCase() })} /></div>
            </div>
            <Button className="w-full" disabled={!rule.voteHeadId || !rule.name || addRule.isPending} onClick={() => addRule.mutate()}>Add rule</Button>
          </CardBody>
        </Card>
        <Card className="col-span-12 lg:col-span-6 2xl:col-span-4">
          <CardHeader title="Runs" subtitle="Memo only: no journal, no bank movement" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Run</TH><TH className="text-right">Receipts</TH><TH>Status</TH></tr></THead>
              <tbody>
                {(runs.data ?? []).map((x) => (
                  <TR key={x.id} className={`cursor-pointer ${x.id === sel ? 'bg-primary/[0.04]' : ''}`} onClick={() => setSel(x.id)}>
                    <TD className="font-medium">{x.runNo}<div className="text-xs font-normal">{formatDate(x.createdAt)} · {x._count.sources} source(s)</div></TD>
                    <TD className="text-right">{formatAmount(x.totalSource, '')}</TD>
                    <TD><StatusBadge status={x.status} /></TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={3}>No runs yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader
            title={r ? `Run ${r.runNo}` : 'Run'}
            subtitle={r ? `Receipts ${formatAmount(r.totalSource, '')} · allocated ${formatAmount(r.allocated, '')} · unallocated ${formatAmount(r.unallocated, '')}` : undefined}
            action={
              r && (
                <div className="flex gap-2">
                  <StatusBadge status={r.status} />
                  {r.status === 'DRAFT' && <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: 'approve' })}>Approve</Button>}
                  {r.status === 'DRAFT' && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: 'cancel', body: { reason: 'Re-run after rule change' } })}>Cancel</Button>}
                </div>
              )
            }
          />
          {r && (
            <>
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Vote head</TH>{METHOD_ORDER.map((m) => <TH key={m} className="text-right">{m.toLowerCase()}</TH>)}<TH className="text-right">Total</TH></tr></THead>
                  <tbody>
                    {r.byVoteHead.map((v) => (
                      <TR key={v.voteHeadId}>
                        <TD><span className="font-medium">{v.code}</span> <span className="text-xs">{v.name}</span></TD>
                        {METHOD_ORDER.map((m) => <TD key={m} className={`text-right ${Number(v.byMethod[m]) < 0 ? 'text-red' : ''}`}>{v.byMethod[m] ? formatAmount(v.byMethod[m], '') : '—'}</TD>)}
                        <TD className="text-right font-semibold">{formatAmount(v.total, '')}</TD>
                      </TR>
                    ))}
                    {!r.byVoteHead.length && <EmptyRow cols={7}>Nothing allocated.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
              <CardBody className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-dark dark:text-white">Sources (verified receipts)</h3>
                  <div className="space-y-1.5 text-xs">
                    {r.slices.map((s, i) => (
                      <div key={i} className="flex justify-between gap-2">
                        <span>{s.facility} · {s.payer} · {s.serviceLine} <span className="text-dark-6">({s.count})</span></span>
                        <span className="font-medium text-dark dark:text-white">{formatAmount(s.receipts, '')}{Number(s.clawbacks) ? <span className="ml-1 text-red">{formatAmount(s.clawbacks, '')}</span> : null}</span>
                      </div>
                    ))}
                  </div>
                </div>
                {r.status === 'DRAFT' && (
                  <div className="space-y-2">
                    <h3 className="text-sm font-semibold text-dark dark:text-white">Assign the unallocated remainder</h3>
                    <select className="input" value={manual.voteHeadId} onChange={(e) => setManual({ ...manual, voteHeadId: e.target.value })}><option value="">Vote head…</option>{(heads.data ?? []).filter((h) => h.active).map((h) => <option key={h.id} value={h.id}>{h.code}</option>)}</select>
                    <div className="flex gap-2">
                      <input className="input" placeholder={`max ${r.unallocated}`} value={manual.amount} onChange={(e) => setManual({ ...manual, amount: e.target.value })} />
                      <input className="input" placeholder="Note" value={manual.note} onChange={(e) => setManual({ ...manual, note: e.target.value })} />
                    </div>
                    <Button size="sm" disabled={!manual.voteHeadId || !manual.amount || manual.note.length < 3 || addManual.isPending} onClick={() => addManual.mutate()}>Add manual line</Button>
                  </div>
                )}
              </CardBody>
            </>
          )}
        </Card>
      </div>
    </>
  );
}
