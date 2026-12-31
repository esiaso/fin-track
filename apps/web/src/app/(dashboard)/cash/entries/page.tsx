'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, BankAccountRow, BankEntryRow, TransferRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const today = () => new Date().toISOString().slice(0, 10);

export default function EntriesAndTransfers() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const banks = useQuery({ queryKey: ['cash-banks', companyId], enabled, queryFn: () => api<BankAccountRow[]>(`/cash/bank-accounts?companyId=${companyId}`) });
  const entries = useQuery({ queryKey: ['cash-entries', companyId], enabled, queryFn: () => api<BankEntryRow[]>(`/cash/bank-entries?companyId=${companyId}`) });
  const transfers = useQuery({ queryKey: ['cash-transfers', companyId], enabled, queryFn: () => api<TransferRow[]>(`/cash/transfers?companyId=${companyId}`) });
  const [t, setT] = useState({ fromBankAccountId: '', toBankAccountId: '', transferDate: today(), amount: '', toAmount: '', reference: '', description: '' });
  const refresh = () => ['cash-entries', 'cash-transfers', 'cash-workbench', 'cash-position', 'cash-exceptions'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const create = useMutation({
    mutationFn: () => api('/cash/transfers', { method: 'POST', body: JSON.stringify({ companyId, ...t, toAmount: cross ? t.toAmount : undefined, description: t.description || undefined }) }),
    onSuccess: () => { setT({ ...t, amount: '', toAmount: '', reference: '', description: '' }); refresh(); },
  });
  const active = (banks.data ?? []).filter((b) => b.active);
  const fromBank = active.find((b) => b.id === t.fromBankAccountId);
  const toBank = active.find((b) => b.id === t.toBankAccountId);
  const cross = !!fromBank && !!toBank && fromBank.currency !== toBank.currency;
  const err = banks.error ?? entries.error ?? transfers.error ?? act.error ?? create.error;
  const drafts = (entries.data ?? []).filter((e) => e.status === 'DRAFT');
  const done = (entries.data ?? []).filter((e) => e.status !== 'DRAFT');

  const paged = usePagedRows(done);
  return (
    <>
      <PageTitle title="Bank entries & transfers" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Bank entries & transfers' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <Card>
        <CardHeader title="Bank entries awaiting approval" subtitle="Charges, interest and unidentified receipts from the statement. Approval by someone other than the preparer posts the entry and clears the line" />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Entry</TH><TH>Account</TH><TH>Statement line</TH><TH>Post against</TH><TH className="text-right">Amount</TH><TH /></tr></THead>
            <tbody>
              {drafts.map((e) => (
                <TR key={e.id}>
                  <TD className="font-medium text-dark dark:text-white">{e.entryNo}<div className="text-xs font-normal">{formatDate(e.entryDate)}{e.ruleId ? ' · by rule' : ''}</div></TD>
                  <TD>{e.bankAccount?.code}</TD>
                  <TD className="max-w-[280px] whitespace-normal">{e.statementLines.map((l) => <div key={l.id}>{formatDate(l.txnDate)} · {l.description}</div>)}</TD>
                  <TD>{e.offsetAccount?.code} {e.offsetAccount?.name}<div className="max-w-[240px] whitespace-normal text-xs">{e.description}</div></TD>
                  <TD className={`text-right font-medium ${Number(e.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(e.amount, '')}</TD>
                  <TD className="text-right">
                    <div className="flex justify-end gap-2">
                      <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/bank-entries/${e.id}/approve` })}>Approve & post</Button>
                      <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/bank-entries/${e.id}/reject`, body: { reason: 'Not a bank item; match it instead' } })}>Reject</Button>
                    </div>
                  </TD>
                </TR>
              ))}
              {!entries.isLoading && !drafts.length && <EmptyRow cols={6}>Nothing awaiting approval. Draft entries from the reconcile screen, or let a bank-charge rule draft them.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Transfers between own accounts" subtitle="Sweeps, top-ups and currency conversions; posted DR receiving account / CR sending account on approval" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Transfer</TH><TH>From → to</TH><TH>Reference</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(transfers.data ?? []).map((x) => (
                  <TR key={x.id}>
                    <TD className="font-medium text-dark dark:text-white">{x.transferNo}<div className="text-xs font-normal">{formatDate(x.transferDate)}</div></TD>
                    <TD>{x.from?.code} → {x.to?.code}</TD>
                    <TD className="text-xs">{x.reference}</TD>
                    <TD className="text-right">{formatAmount(x.amount, x.from?.currency ?? '')}{x.toAmount ? <div className="text-xs">→ {formatAmount(x.toAmount, x.to?.currency ?? '')}</div> : null}</TD>
                    <TD><StatusBadge status={x.status} />{x.rejectReason && <div className="mt-0.5 text-xs">{x.rejectReason}</div>}</TD>
                    <TD className="text-right">
                      {x.status === 'DRAFT' && (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/transfers/${x.id}/approve` })}>Approve</Button>
                          <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/transfers/${x.id}/reject`, body: { reason: 'Not required' } })}>Reject</Button>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
                {!transfers.isLoading && !transfers.data?.length && <EmptyRow cols={6}>No transfers yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Draft a transfer" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">From</label><select className="input" value={t.fromBankAccountId} onChange={(e) => setT({ ...t, fromBankAccountId: e.target.value })}><option value="">Select…</option>{active.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name} ({b.currency})</option>)}</select></div>
            <div><label className="label">To</label><select className="input" value={t.toBankAccountId} onChange={(e) => setT({ ...t, toBankAccountId: e.target.value })}><option value="">Select…</option>{active.filter((b) => b.id !== t.fromBankAccountId).map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name} ({b.currency})</option>)}</select></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Date</label><input type="date" className="input" value={t.transferDate} onChange={(e) => setT({ ...t, transferDate: e.target.value })} /></div>
              <div><label className="label">Amount{fromBank ? ` (${fromBank.currency})` : ''}</label><input className="input" inputMode="decimal" value={t.amount} onChange={(e) => setT({ ...t, amount: e.target.value })} /></div>
            </div>
            {cross && (
              <div><label className="label">Amount received ({toBank!.currency})</label><input className="input" inputMode="decimal" value={t.toAmount} onChange={(e) => setT({ ...t, toAmount: e.target.value })} /><p className="mt-1 text-xs">Each account moves at the approved rate of the day; the difference from the deal is a realised exchange gain or loss.</p></div>
            )}
            <div><label className="label">Bank reference</label><input className="input" placeholder="SWEEP-1120" value={t.reference} onChange={(e) => setT({ ...t, reference: e.target.value })} /></div>
            <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={!t.fromBankAccountId || !t.toBankAccountId || !t.amount || (cross && !t.toAmount) || t.reference.length < 3 || create.isPending} onClick={() => create.mutate()}>Submit for approval</Button>
          </CardBody>
        </Card>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Decided bank entries" />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Entry</TH><TH>Account</TH><TH>Description</TH><TH>Posted against</TH><TH className="text-right">Amount</TH><TH>Status</TH></tr></THead>
            <tbody>
              {paged.rows.map((e) => (
                <TR key={e.id}>
                  <TD className="font-medium text-dark dark:text-white">{e.entryNo}<div className="text-xs font-normal">{formatDate(e.entryDate)}</div></TD>
                  <TD>{e.bankAccount?.code}</TD>
                  <TD className="max-w-[300px] whitespace-normal">{e.description}</TD>
                  <TD>{e.offsetAccount?.code} {e.offsetAccount?.name}</TD>
                  <TD className="text-right">{formatAmount(e.amount, '')}</TD>
                  <TD><StatusBadge status={e.status} />{e.rejectReason && <div className="mt-0.5 text-xs">{e.rejectReason}</div>}</TD>
                </TR>
              ))}
              {!entries.isLoading && !done.length && <EmptyRow cols={6}>None yet.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['entry', 'entries']} />
        </div>
      </Card>
    </>
  );
}
