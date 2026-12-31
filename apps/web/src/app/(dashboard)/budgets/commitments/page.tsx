'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CommitmentDetail, CommitmentRow, EXCEPTION_LABEL, VoteHead } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePage } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function CommitmentsPage() {
  return (
    <Suspense>
      <Commitments />
    </Suspense>
  );
}

function Commitments() {
  const params = useSearchParams();
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [f, setF] = useState({ source: '', status: 'OPEN', voteHeadId: '', exceptions: params.get('exceptions') === 'true' });
  const page = usePage();
  const filter = (patch: Partial<typeof f>) => { setF({ ...f, ...patch }); page.reset(); };
  const [sel, setSel] = useState(params.get('id') ?? '');
  const qs = new URLSearchParams({ companyId: companyId ?? '', ...(f.source ? { source: f.source } : {}), ...(f.status ? { status: f.status } : {}), ...(f.voteHeadId ? { voteHeadId: f.voteHeadId } : {}), ...(f.exceptions ? { exceptions: 'true' } : {}) });
  const list = useQuery({ queryKey: ['bg-commitments', qs.toString(), page.query], enabled, queryFn: () => api<{ items: CommitmentRow[]; total: number; openBase: string; waitingForRate: number }>(`/budgets/commitments?${qs}&${page.query}`), placeholderData: keepPreviousData });
  const heads = useQuery({ queryKey: ['bg-vote-heads', companyId], enabled, queryFn: () => api<VoteHead[]>(`/budgets/vote-heads?companyId=${companyId}`) });
  const detail = useQuery({ queryKey: ['bg-commitment', sel], enabled: !!sel, queryFn: () => api<CommitmentDetail>(`/budgets/commitments/${sel}`) });
  const [rel, setRel] = useState({ amount: '', reason: '' });
  const refresh = () => ['bg-commitments', 'bg-commitment', 'bg-position'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const release = useMutation({ mutationFn: () => api(`/budgets/commitments/${sel}/release`, { method: 'POST', body: JSON.stringify(rel) }), onSuccess: () => { setRel({ amount: '', reason: '' }); refresh(); } });
  const ack = useMutation({ mutationFn: () => api(`/budgets/commitments/${sel}/acknowledge`, { method: 'POST', body: JSON.stringify({ note: 'Reviewed against budget' }) }), onSuccess: refresh });
  const rows = list.data?.items ?? [];
  // Totals of everything the filter matches, not only this page.
  const waiting = list.data?.waitingForRate;
  const c = detail.data;
  const err = list.error ?? detail.error ?? release.error ?? ack.error;

  return (
    <>
      <PageTitle title="Commitments" crumbs={[{ label: 'Budgets', href: '/budgets' }, { label: 'Commitments' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <Card>
        <CardHeader title="Requisitions and purchase orders" subtitle={`${list.data?.total ?? 0} in all · open ${formatAmount(list.data?.openBase ?? '0')}${waiting ? ` (+${waiting} waiting for an exchange rate)` : ''} · net of recoverable VAT`} />
        <CardBody className="grid grid-cols-1 gap-3 pb-0 sm:grid-cols-4">
          <select className="input" value={f.source} onChange={(e) => filter({ source: e.target.value })}><option value="">All sources</option><option value="REQUISITION">Requisitions (pre-commitments)</option><option value="PO_LINE">PO lines (commitments)</option></select>
          <select className="input" value={f.status} onChange={(e) => filter({ status: e.target.value })}><option value="">Any status</option><option value="OPEN">Open</option><option value="CLOSED">Closed</option><option value="CONVERTED">Converted to PO</option><option value="CANCELLED">Cancelled</option></select>
          <select className="input" value={f.voteHeadId} onChange={(e) => filter({ voteHeadId: e.target.value })}><option value="">All vote heads</option><option value="UNASSIGNED">Unassigned</option>{(heads.data ?? []).map((h) => <option key={h.id} value={h.id}>{h.code}</option>)}</select>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.exceptions} onChange={(e) => filter({ exceptions: e.target.checked })} /> Exceptions only</label>
        </CardBody>
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Document</TH><TH>Vote head</TH><TH>Date</TH><TH className="text-right">Committed</TH><TH className="text-right">Relieved</TH><TH className="text-right">Received n/i</TH><TH className="text-right">Open</TH><TH>Status</TH></tr></THead>
            <tbody>
              {rows.map((r) => (
                <TR key={r.id} className={`cursor-pointer ${r.id === sel ? 'bg-primary/[0.04]' : ''}`} onClick={() => setSel(r.id)}>
                  <TD><div className="flex items-center gap-2"><StatusBadge status={r.source} label={r.source === 'PO_LINE' ? 'PO' : 'PR'} /><span className="font-medium">{r.documentNo}</span></div><div className="max-w-[240px] truncate text-xs">{r.description}</div></TD>
                  <TD>{r.voteHead ? r.voteHead.code : <span className="text-amber">Unassigned</span>}</TD>
                  <TD>{formatDate(r.commitDate)}</TD>
                  <TD className="text-right">{formatAmount(r.amount, '')}{r.currency !== 'KES' ? ` ${r.currency}` : ''}</TD>
                  <TD className="text-right">{Number(r.relieved) ? formatAmount(r.relieved, '') : '—'}</TD>
                  <TD className="text-right">{Number(r.receivedNotInvoiced) ? formatAmount(r.receivedNotInvoiced, '') : '—'}</TD>
                  <TD className="text-right font-semibold">{formatAmount(r.open, '')}{r.currency !== 'KES' && <div className="text-xs font-normal">{r.baseOpen === null ? 'No rate yet' : `KES ${formatAmount(r.baseOpen, '')} @ ${Number(r.fxRate)}`}</div>}</TD>
                  <TD className="space-x-1"><StatusBadge status={r.status} />{r.exception && <StatusBadge status={r.exception} label={`${EXCEPTION_LABEL[r.exception]}${r.exceptionAckAt ? ' ✓' : ''}`} />}</TD>
                </TR>
              ))}
              {!list.isLoading && !rows.length && <EmptyRow cols={8}>No commitments match.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...page.pager} total={list.data?.total ?? 0} noun={['commitment', 'commitments']} />
        </div>
      </Card>

      {c && (
        <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
          <Card className="col-span-12 xl:col-span-8">
            <CardHeader title={c.documentNo} subtitle={`${c.description}${c.requisitionRef ? ` · requisition ${c.requisitionRef}` : ''}${c.expenseKey ? ` · ${c.expenseKey}` : ''}`} action={<StatusBadge status={c.status} />} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Date</TH><TH>Movement</TH><TH>Trigger</TH><TH className="text-right">Effect on open</TH></tr></THead>
                <tbody>
                  {c.entries.map((e) => (
                    <TR key={e.id}>
                      <TD>{formatDate(e.entryDate)}</TD>
                      <TD><StatusBadge status={e.kind === 'COMMIT' ? 'OPEN' : e.kind === 'RELIEVE' ? 'SETTLED' : e.kind === 'CONVERT' ? 'CONVERTED' : e.kind === 'RELEASE' ? 'CLOSED' : 'PENDING'} label={e.kind.toLowerCase()} /></TD>
                      <TD className="max-w-[320px] whitespace-normal text-xs">{e.trigger}{e.reason ? ` · ${e.reason}` : ''}</TD>
                      <TD className={`text-right ${Number(e.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(e.amount, '')}</TD>
                    </TR>
                  ))}
                  {!c.entries.length && <EmptyRow cols={4}>No movements.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card className="col-span-12 xl:col-span-4">
            <CardHeader title="Actions" />
            <CardBody className="space-y-3">
              {c.exception && (
                <div className="rounded-lg bg-amber-soft p-3 text-sm text-amber">
                  {EXCEPTION_LABEL[c.exception]}{c.exceptionAckAt ? ` · acknowledged ${formatDate(c.exceptionAckAt)}` : ''}
                  {!c.exceptionAckAt && <Button size="sm" variant="outline" className="mt-2 w-full" disabled={ack.isPending} onClick={() => ack.mutate()}>Acknowledge (checker)</Button>}
                </div>
              )}
              {c.status === 'OPEN' ? (
                <>
                  <p className="text-xs">Release part of the open {formatAmount(c.open)} that will not be spent. SupplyTrack closing or cancelling the PO releases it automatically.</p>
                  <input className="input" placeholder="Amount" value={rel.amount} onChange={(e) => setRel({ ...rel, amount: e.target.value })} />
                  <input className="input" placeholder="Reason" value={rel.reason} onChange={(e) => setRel({ ...rel, reason: e.target.value })} />
                  <Button className="w-full" disabled={!rel.amount || rel.reason.length < 3 || release.isPending} onClick={() => release.mutate()}>Release</Button>
                </>
              ) : <p className="text-sm">Nothing open to release.</p>}
            </CardBody>
          </Card>
        </div>
      )}
    </>
  );
}
