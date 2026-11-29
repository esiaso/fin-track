'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, BankAccountRow, BankReconDetail, BankReconRow, ReconFigures, ReconItem, ReconPreview, StatementRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

function Statement({ f, currency }: { f: ReconFigures; currency: string }) {
  const row = (label: string, v: string, opts: { sign?: '+' | '−'; strong?: boolean; tone?: string } = {}) => (
    <div className={`flex justify-between gap-4 py-1.5 ${opts.strong ? 'border-t border-stroke font-semibold text-dark dark:border-stroke-dark dark:text-white' : ''}`}>
      <span>{opts.sign ? <span className="mr-1 inline-block w-3">{opts.sign}</span> : null}{label}</span>
      <span className={opts.tone}>{formatAmount(v, '')}</span>
    </div>
  );
  const nil = Number(f.difference) === 0;
  return (
    <div className="grid grid-cols-1 gap-6 text-sm lg:grid-cols-2">
      <div>
        <p className="mb-1 text-xs font-medium uppercase tracking-wide">Bank side</p>
        {row('Balance per bank statement', f.statementBalance)}
        {row('Deposits in transit', f.depositsInTransit, { sign: '+' })}
        {row('Unpresented payments', f.unpresentedPayments, { sign: '−' })}
        {row(`Adjusted bank balance (${currency})`, f.adjustedBank, { strong: true })}
      </div>
      <div>
        <p className="mb-1 text-xs font-medium uppercase tracking-wide">Book side</p>
        {row('Balance per general ledger', f.glBalance)}
        {row('Bank credits not in the ledger', f.unrecordedCredits, { sign: '+' })}
        {row('Bank debits not in the ledger', f.unrecordedDebits, { sign: '−' })}
        {row(`Adjusted book balance (${currency})`, f.adjustedBook, { strong: true })}
      </div>
      <div className={`rounded-lg px-4 py-3 lg:col-span-2 ${nil ? 'bg-green-soft text-green' : 'bg-red-soft text-red'}`}>
        <span className="font-semibold">{nil ? 'Reconciled: no unexplained difference' : `Unexplained difference ${formatAmount(f.difference, currency)}`}</span>
        {!nil && <span className="block text-xs">Match or record the remaining items, or resolve the statement balance gap, before approval.</span>}
      </div>
    </div>
  );
}

function Items({ title, items }: { title: string; items: ReconItem[] }) {
  return (
    <div>
      <p className="mb-2 text-sm font-medium text-dark dark:text-white">{title} ({items.length})</p>
      <Table>
        <THead><tr><TH>Date</TH><TH>Item</TH><TH className="text-right">Amount</TH></tr></THead>
        <tbody>
          {items.slice(0, 50).map((i) => (
            <TR key={i.id}><TD>{formatDate(i.date)}</TD><TD className="max-w-[280px] whitespace-normal">{i.description}{i.ref ? <div className="text-xs">{i.ref}</div> : null}</TD><TD className={`text-right ${Number(i.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(i.amount, '')}</TD></TR>
          ))}
          {!items.length && <EmptyRow cols={3}>None.</EmptyRow>}
        </tbody>
      </Table>
    </div>
  );
}

function Reconciliations() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const params = useSearchParams();
  const enabled = !!companyId;
  const banks = useQuery({ queryKey: ['cash-banks', companyId], enabled, queryFn: () => api<BankAccountRow[]>(`/cash/bank-accounts?companyId=${companyId}`) });
  const [bankId, setBankId] = useState(params.get('account') ?? '');
  const list = useQuery({ queryKey: ['cash-recons', companyId], enabled, queryFn: () => api<BankReconRow[]>(`/cash/reconciliations?companyId=${companyId}`) });
  useEffect(() => {
    // Default to the account last reconciled, else the first active one.
    if (bankId || !banks.data?.length || !list.data) return;
    setBankId(list.data[0]?.bankAccountId ?? banks.data.find((b) => b.active)?.id ?? banks.data[0].id);
  }, [banks.data, list.data, bankId]);
  const statements = useQuery({ queryKey: ['cash-statements', companyId, bankId], enabled: !!bankId, queryFn: () => api<StatementRow[]>(`/cash/statements?companyId=${companyId}&bankAccountId=${bankId}`) });
  const [asOf, setAsOf] = useState('');
  useEffect(() => { setAsOf(statements.data?.[0]?.periodTo.slice(0, 10) ?? ''); }, [statements.data]);
  const preview = useQuery({ queryKey: ['cash-recon-preview', bankId, asOf], enabled: !!bankId && !!asOf, queryFn: () => api<ReconPreview>(`/cash/bank-accounts/${bankId}/reconciliation-preview?asOf=${asOf}`) });
  const [openId, setOpenId] = useState<string | null>(null);
  const detail = useQuery({ queryKey: ['cash-recon', openId], enabled: !!openId, queryFn: () => api<BankReconDetail>(`/cash/reconciliations/${openId}`) });
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const refresh = () => ['cash-recons', 'cash-recon', 'cash-recon-preview', 'cash-position', 'cash-exceptions'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const prepare = useMutation({ mutationFn: () => api<BankReconRow>('/cash/reconciliations', { method: 'POST', body: JSON.stringify({ bankAccountId: bankId, asOfDate: asOf, note: note || undefined }) }), onSuccess: (r) => { setOpenId(r.id); setNote(''); refresh(); } });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const p = preview.data;
  const bank = banks.data?.find((b) => b.id === bankId);
  const err = banks.error ?? statements.error ?? preview.error ?? list.error ?? prepare.error ?? act.error ?? detail.error;
  const dd = detail.data;

  return (
    <>
      <PageTitle
        title="Bank reconciliations"
        crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Reconciliations' }]}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select className="input w-auto min-w-[220px]" value={bankId} onChange={(e) => setBankId(e.target.value)}>{(banks.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select>
            {statements.data?.length ? <select className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)}>{(statements.data ?? []).map((s) => <option key={s.id} value={s.periodTo.slice(0, 10)}>{formatDate(s.periodTo)} · {s.statementRef}</option>)}</select> : null}
          </div>
        }
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-7">
          <CardHeader title={p ? `${bank?.name ?? ''} at ${formatDate(p.asOfDate)}` : 'Reconciliation statement'} subtitle={p ? `Statement ${p.statementRef} · cleared items are those matched on or before this date` : 'Choose an account and a statement end date'} />
          <CardBody>
            {p ? (
              <>
                <Statement f={p} currency={bank?.currency ?? 'KES'} />
                {p.continuityGaps.length > 0 && <p className="mt-3 text-sm text-amber">Statement balance gaps: {p.continuityGaps.map((g) => `${g.statementRef} (${formatAmount(g.difference, '')})`).join(', ')}</p>}
                <div className="mt-4 flex flex-wrap items-end gap-3">
                  <div className="flex-1"><label className="label">Note (optional)</label><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></div>
                  <Button disabled={prepare.isPending} onClick={() => prepare.mutate()}>Prepare and submit</Button>
                </div>
              </>
            ) : <p className="text-sm">{statements.data && !statements.data.length ? 'Import a statement for this account first.' : 'Loading…'}</p>}
          </CardBody>
        </Card>
        <div className="col-span-12 space-y-4 xl:col-span-5 2xl:space-y-7">
          {p && <Card><CardBody className="space-y-5"><Items title="Ledger items not through the bank" items={p.unclearedGl} /><Items title="Bank items not in the ledger" items={p.unrecordedStatement} /></CardBody></Card>}
        </div>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Sign-offs" subtitle="Prepared by one person, approved by another; approval freezes every match up to that date" action={<input className="input h-9 w-[220px]" placeholder="Reason, if rejecting" value={reason} onChange={(e) => setReason(e.target.value)} />} />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Account</TH><TH>As of</TH><TH className="text-right">Statement</TH><TH className="text-right">Ledger</TH><TH className="text-right">Difference</TH><TH>Status</TH><TH /></tr></THead>
            <tbody>
              {(list.data ?? []).map((r) => (
                <TR key={r.id} className={`cursor-pointer ${openId === r.id ? 'bg-primary/[0.04]' : ''}`} onClick={() => setOpenId(r.id)}>
                  <TD className="font-medium text-dark dark:text-white">{r.bankAccount?.name}<div className="text-xs font-normal">{r.bankAccount?.code}</div></TD>
                  <TD>{formatDate(r.asOfDate)}</TD>
                  <TD className="text-right">{formatAmount(r.statementBalance, '')}</TD>
                  <TD className="text-right">{formatAmount(r.glBalance, '')}</TD>
                  <TD className={`text-right font-semibold ${Number(r.difference) ? 'text-red' : 'text-green'}`}>{formatAmount(r.difference, '')}</TD>
                  <TD><StatusBadge status={r.status} label={r.status === 'SUBMITTED' ? 'Awaiting approval' : undefined} />{r.rejectReason && <div className="mt-0.5 max-w-[200px] whitespace-normal text-xs">{r.rejectReason}</div>}</TD>
                  <TD className="text-right" onClick={(e) => e.stopPropagation()}>
                    {r.status === 'SUBMITTED' && (
                      <div className="flex justify-end gap-2">
                        <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/cash/reconciliations/${r.id}/approve` })}>Approve</Button>
                        <Button size="sm" variant="ghost" disabled={act.isPending || reason.length < 3} onClick={() => act.mutate({ path: `/cash/reconciliations/${r.id}/reject`, body: { reason } })}>Reject</Button>
                      </div>
                    )}
                  </TD>
                </TR>
              ))}
              {!list.isLoading && !list.data?.length && <EmptyRow cols={7}>No reconciliations prepared yet.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      {dd && (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title={`${dd.bankAccount.name} at ${formatDate(dd.asOfDate)}`} subtitle={`Prepared by ${dd.preparedByName ?? '—'} ${formatDate(dd.preparedAt)}${dd.decidedByName ? ` · ${dd.status === 'APPROVED' ? 'approved' : 'decided'} by ${dd.decidedByName} ${formatDate(dd.decidedAt)}` : ''}${dd.note ? ` · ${dd.note}` : ''}`} action={<StatusBadge status={dd.status} />} />
          <CardBody className="space-y-6">
            <Statement f={dd} currency={dd.bankAccount.currency} />
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-2"><Items title="Ledger items not through the bank" items={dd.snapshot.unclearedGl} /><Items title="Bank items not in the ledger" items={dd.snapshot.unrecordedStatement} /></div>
          </CardBody>
        </Card>
      )}
    </>
  );
}

export default function ReconciliationsPage() {
  return <Suspense><Reconciliations /></Suspense>;
}
