'use client';

import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ReconDetail } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { DocumentsPanel } from '@/components/governance/documents-panel';
import { RECON_LABEL } from '@/components/governance/labels';
import { formatAmount, formatDate } from '@/lib/utils';

export default function ReconciliationPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['recon', id], queryFn: () => api<ReconDetail>(`/governance/recon/${id}`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['recon', id] }); qc.invalidateQueries({ queryKey: ['recon-period'] }); };
  const act = useMutation({ mutationFn: (x: { method?: string; path: string; body?: unknown }) => api(`/governance/recon/${id}${x.path}`, { method: x.method ?? 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const r = q.data;
  const [support, setSupport] = useState({ balance: '', source: '' });
  const [item, setItem] = useState({ description: '', reference: '', amount: '' });
  const [note, setNote] = useState('');
  useEffect(() => { if (r) setSupport({ balance: r.supportingBalance ?? '', source: r.supportingSource ?? '' }); }, [r?.supportingBalance, r?.supportingSource]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <PageTitle
        title={r ? `${r.account.code} ${r.account.name} · ${r.period.code}` : 'Reconciliation'}
        crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Account reconciliations', href: '/close/reconciliations' }, { label: r?.account.code ?? '…' }]}
        action={r ? <StatusBadge status={r.state} label={RECON_LABEL[r.state]} /> : undefined}
      />
      {q.error || act.error ? <div className="mb-4"><ErrorNotice error={q.error ?? act.error} /></div> : null}
      {r ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
          <div className="space-y-4 xl:col-span-2 2xl:space-y-7">
            <Card>
              <CardHeader title={`Balance at ${formatDate(r.asOf)}`} subtitle={`Preparer ${r.preparer.name ?? '—'} · reviewer ${r.reviewer.name ?? '—'}. Amounts are debit positive, as in the ledger.`} />
              <CardBody className="space-y-4 text-sm">
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Fig label="Ledger at period end" value={r.ledgerBalance} />
                  <Fig label="Supporting balance" value={r.supportingBalance} />
                  <Fig label="Explained by items" value={r.items.reduce((a, i) => a + Number(i.amount), 0).toFixed(2)} />
                  <Fig label="Unexplained" value={r.unexplained} strong testId="recon-unexplained" />
                </dl>
                {r.liveLedgerBalance !== r.ledgerBalance ? <p className="rounded-[7px] bg-amber-soft px-4 py-3 text-dark dark:text-white">The ledger now shows {formatAmount(r.liveLedgerBalance, '')} for this date, not {formatAmount(r.ledgerBalance, '')}. A late posting changed it; reopen and re-prepare.</p> : null}
                {r.supportingSource ? <p className="text-dark-5">Support: {r.supportingSource}</p> : null}
                {r.can.edit ? (
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="w-44"><label className="label" htmlFor="sb">Supporting balance</label><input id="sb" className="input" inputMode="decimal" value={support.balance} onChange={(e) => setSupport({ ...support, balance: e.target.value })} /></div>
                    <div className="min-w-[240px] flex-1"><label className="label" htmlFor="ss">Source</label><input id="ss" className="input" placeholder="e.g. Supplier statement, 30 Nov" value={support.source} onChange={(e) => setSupport({ ...support, source: e.target.value })} /></div>
                    <Button size="sm" variant="outline" disabled={act.isPending || !support.balance || support.source.trim().length < 3} onClick={() => act.mutate({ method: 'PATCH', path: '/support', body: { supportingBalance: support.balance, supportingSource: support.source } })}>Save support</Button>
                  </div>
                ) : null}
              </CardBody>
            </Card>

            <Card>
              <CardHeader title="Reconciling items" subtitle="+ where the ledger is above the support, − where it is below. Items filled in from the bank reconciliation or sub-ledger are marked automatic." />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Description</TH><TH>Reference</TH><TH>Date</TH><TH className="text-right">Amount</TH><TH></TH></tr></THead>
                  <tbody>
                    {r.items.map((i) => (
                      <TR key={i.id}>
                        <TD className="max-w-[360px] whitespace-normal">{i.description}{i.auto ? <span className="ml-2 text-xs text-dark-5">automatic</span> : null}</TD>
                        <TD>{i.reference ?? ''}</TD>
                        <TD>{i.itemDate ? formatDate(i.itemDate) : ''}</TD>
                        <TD className="text-right tabular-nums">{formatAmount(i.amount, '')}</TD>
                        <TD className="text-right">{r.can.edit && <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ method: 'DELETE', path: `/items/${i.id}` })}>Remove</Button>}</TD>
                      </TR>
                    ))}
                    {!r.items.length && <EmptyRow cols={5}>No reconciling items.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
              {r.can.edit ? (
                <CardBody className="flex flex-wrap items-end gap-3 text-sm">
                  <div className="min-w-[220px] flex-1"><label className="label" htmlFor="idesc">Description</label><input id="idesc" className="input" value={item.description} onChange={(e) => setItem({ ...item, description: e.target.value })} /></div>
                  <div className="w-36"><label className="label" htmlFor="iref">Reference</label><input id="iref" className="input" value={item.reference} onChange={(e) => setItem({ ...item, reference: e.target.value })} /></div>
                  <div className="w-36"><label className="label" htmlFor="iamt">Amount</label><input id="iamt" className="input" inputMode="decimal" value={item.amount} onChange={(e) => setItem({ ...item, amount: e.target.value })} /></div>
                  <Button size="sm" variant="outline" disabled={act.isPending || item.description.trim().length < 3 || !item.amount} onClick={() => act.mutate({ path: '/items', body: { description: item.description, reference: item.reference || undefined, amount: item.amount } }, { onSuccess: () => setItem({ description: '', reference: '', amount: '' }) })}>Add item</Button>
                </CardBody>
              ) : null}
            </Card>
          </div>

          <div className="space-y-4 2xl:space-y-7">
            <Card>
              <CardHeader title="Sign-off" subtitle="The preparer submits once nothing is unexplained; the named reviewer signs off." />
              <CardBody className="space-y-3 text-sm">
                {r.preparedAt ? <p>Prepared by <b>{r.preparedBy}</b> on {formatDate(r.preparedAt)}</p> : null}
                {r.reviewedAt ? <p>Reviewed by <b>{r.reviewedBy}</b> on {formatDate(r.reviewedAt)}{r.reviewNote ? `: “${r.reviewNote}”` : ''}</p> : null}
                {r.returnNote && r.status === 'DRAFT' ? <p className="rounded-[7px] bg-amber-soft px-3 py-2 text-dark dark:text-white">Sent back: “{r.returnNote}”</p> : null}
                {r.can.edit && r.status === 'DRAFT' ? <Button size="sm" disabled={act.isPending || r.unexplained === null || Number(r.unexplained) !== 0} onClick={() => act.mutate({ path: '/prepare' })}>Submit for review</Button> : null}
                {(r.can.review && r.status === 'PREPARED') || (r.can.reopen && r.status !== 'DRAFT') ? (
                  <>
                    <div><label className="label" htmlFor="rnote">Note</label><input id="rnote" className="input" value={note} placeholder="Needed to send back or reopen" onChange={(e) => setNote(e.target.value)} /></div>
                    <div className="flex flex-wrap gap-2">
                      {r.can.review && r.status === 'PREPARED' ? (
                        <>
                          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: '/review', body: { note: note || undefined } }, { onSuccess: () => setNote('') })}>Review and sign off</Button>
                          <Button size="sm" variant="outline" disabled={act.isPending || note.trim().length < 3} onClick={() => act.mutate({ path: '/return', body: { note } }, { onSuccess: () => setNote('') })}>Send back</Button>
                        </>
                      ) : null}
                      {r.can.reopen ? <Button size="sm" variant="ghost" disabled={act.isPending || note.trim().length < 3} onClick={() => act.mutate({ path: '/reopen', body: { note } }, { onSuccess: () => setNote('') })}>Reopen</Button> : null}
                    </div>
                  </>
                ) : null}
              </CardBody>
            </Card>
            <DocumentsPanel entityType="RECONCILIATION" entityId={r.id} subtitle="Statements, schedules and confirmations that support the balance" onChange={refresh} />
          </div>
        </div>
      ) : null}
    </>
  );
}

function Fig({ label, value, strong, testId }: { label: string; value: string | null; strong?: boolean; testId?: string }) {
  return (
    <div>
      <dt className="text-xs text-dark-5">{label}</dt>
      <dd data-testid={testId} className={`tabular-nums ${strong ? 'text-lg font-bold' : 'font-medium'} text-dark dark:text-white`}>{value === null ? '—' : formatAmount(value, '')}</dd>
    </div>
  );
}
