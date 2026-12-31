'use client';

import Link from 'next/link';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, BankAccountRow, ImportResult, StatementDetail, StatementRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const FORMATS = [
  ['CSV', 'Bank CSV export'],
  ['MPESA_CSV', 'M-PESA organisation statement (CSV)'],
  ['MT940', 'SWIFT MT940'],
] as const;

function Statements() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const params = useSearchParams();
  const enabled = !!companyId;
  const banks = useQuery({ queryKey: ['cash-banks', companyId], enabled, queryFn: () => api<BankAccountRow[]>(`/cash/bank-accounts?companyId=${companyId}`) });
  const list = useQuery({ queryKey: ['cash-statements', companyId], enabled, queryFn: () => api<StatementRow[]>(`/cash/statements?companyId=${companyId}`) });
  const [selected, setSelected] = useState<string | null>(params.get('id'));
  const detail = useQuery({ queryKey: ['cash-statement', selected], enabled: !!selected, queryFn: () => api<StatementDetail>(`/cash/statements/${selected}`) });
  const [f, setF] = useState({ bankAccountId: '', format: 'CSV' as (typeof FORMATS)[number][0], content: '', fileName: '', statementRef: '', openingBalance: '', closingBalance: '' });
  const [result, setResult] = useState<ImportResult | null>(null);

  const imp = useMutation({
    mutationFn: () =>
      api<ImportResult>('/cash/statements', {
        method: 'POST',
        body: JSON.stringify({ bankAccountId: f.bankAccountId, format: f.format, content: f.content, fileName: f.fileName || undefined, statementRef: f.statementRef || undefined, openingBalance: f.openingBalance || undefined, closingBalance: f.closingBalance || undefined }),
      }),
    onSuccess: (r) => {
      setResult(r);
      setSelected(r.statement.id);
      setF({ ...f, content: '', fileName: '', statementRef: '', openingBalance: '', closingBalance: '' });
      ['cash-statements', 'cash-position', 'cash-exceptions', 'cash-workbench'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
    },
  });
  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    const guess = /^:20:|\{4:/m.test(text) ? 'MT940' : /receipt no\.?/i.test(text.slice(0, 400)) ? 'MPESA_CSV' : f.format;
    setF({ ...f, content: text, fileName: file.name, format: guess });
  };
  const err = banks.error ?? list.error ?? imp.error ?? detail.error;
  const d = detail.data;

  const paged = usePagedRows(d?.lines, selected ?? '');
  return (
    <>
      <PageTitle title="Bank statements" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Bank statements' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Import a statement" subtitle="The file must add up and follow the previous statement; the same file twice is ignored" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">Account</label><select className="input" value={f.bankAccountId} onChange={(e) => setF({ ...f, bankAccountId: e.target.value })}><option value="">Select…</option>{(banks.data ?? []).filter((b) => b.active).map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select></div>
            <div><label className="label">Format</label><select className="input" value={f.format} onChange={(e) => setF({ ...f, format: e.target.value as typeof f.format })}>{FORMATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
            <div><label className="label">File</label><input type="file" accept=".csv,.txt,.sta,.mt940,.940" className="input py-2" onChange={(e) => onFile(e.target.files?.[0])} />{f.fileName && <p className="mt-1 text-xs">{f.fileName} · {f.content.split('\n').length} lines read</p>}</div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Opening balance</label><input className="input" placeholder="from file" value={f.openingBalance} onChange={(e) => setF({ ...f, openingBalance: e.target.value })} /></div>
              <div><label className="label">Closing balance</label><input className="input" placeholder="from file" value={f.closingBalance} onChange={(e) => setF({ ...f, closingBalance: e.target.value })} /></div>
            </div>
            <p className="text-xs md:col-span-2 2xl:col-span-1">Balances are read from the file's running balance (CSV) or :60:/:62: tags (MT940). Give them only when the file has neither.</p>
            <div><label className="label">Statement reference (optional)</label><input className="input" value={f.statementRef} onChange={(e) => setF({ ...f, statementRef: e.target.value })} /></div>
            <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={!f.bankAccountId || !f.content || imp.isPending} onClick={() => imp.mutate()}>Import and auto-match</Button>
            {result && (
              <div className="rounded-lg bg-gray-2 px-4 py-3 text-sm md:col-span-2 2xl:col-span-1 dark:bg-white/5">
                {result.duplicate ? <p>This file was already imported as {result.statement.statementRef}; nothing changed.</p> : (
                  <>
                    <p className="font-medium text-dark dark:text-white">{result.statement.statementRef}: {result.statement.lineCount} lines</p>
                    {result.autoMatch && <p>{result.autoMatch.confirmed} matched, {result.autoMatch.proposed} suggested, {result.autoMatch.bankEntriesDrafted} bank entries drafted. <Link className="text-primary" href={`/cash/reconcile?account=${result.statement.bankAccountId}`}>Reconcile</Link></p>}
                  </>
                )}
                {result.warnings.map((w) => <p key={w} className="mt-1 text-amber">{w}</p>)}
              </div>
            )}
          </CardBody>
        </Card>

        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Imported statements" subtitle="Select one to see its lines and how each was cleared" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Statement</TH><TH>Period</TH><TH className="text-right">Opening</TH><TH className="text-right">Closing</TH><TH className="text-right">Lines</TH><TH>Cleared</TH></tr></THead>
              <tbody>
                {(list.data ?? []).map((s) => (
                  <TR key={s.id} className={`cursor-pointer ${selected === s.id ? 'bg-primary/[0.04]' : ''}`} onClick={() => setSelected(s.id)}>
                    <TD><span className="font-medium text-dark dark:text-white">{s.statementRef}</span><div className="text-xs">{s.bankAccount.code} · {s.format}</div></TD>
                    <TD>{formatDate(s.periodFrom)} – {formatDate(s.periodTo)}{s.continuityDiff && Number(s.continuityDiff) !== 0 ? <div className="text-xs text-red">gap {formatAmount(s.continuityDiff, '')}</div> : null}</TD>
                    <TD className="text-right">{formatAmount(s.openingBalance, '')}</TD>
                    <TD className="text-right">{formatAmount(s.closingBalance, '')}</TD>
                    <TD className="text-right">{s.lineCount}</TD>
                    <TD>
                      <div className="flex w-28 items-center gap-1.5">
                        <div className="h-1.5 flex-1 rounded-full bg-gray-2 dark:bg-white/10"><div className="h-1.5 rounded-full bg-green" style={{ width: `${s.lineCount ? (s.matched / s.lineCount) * 100 : 100}%` }} /></div>
                        <span className="text-xs">{s.matched}/{s.lineCount}</span>
                      </div>
                    </TD>
                  </TR>
                ))}
                {!list.isLoading && !list.data?.length && <EmptyRow cols={6}>No statements imported yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>

      {d && (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title={`${d.statementRef} · ${d.bankAccount.name}`} subtitle={`${formatDate(d.periodFrom)} to ${formatDate(d.periodTo)} · in ${formatAmount(d.totalIn, '')} · out ${formatAmount(d.totalOut, '')}`} action={<Link className="text-sm text-primary" href={`/cash/reconcile?account=${d.bankAccountId}`}>Open in reconcile</Link>} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>#</TH><TH>Date</TH><TH>Description</TH><TH>Reference</TH><TH className="text-right">Amount</TH><TH className="text-right">Balance</TH><TH>Status</TH></tr></THead>
              <tbody>
                {paged.rows.map((l) => (
                  <TR key={l.id}>
                    <TD>{l.lineNo}</TD>
                    <TD>{formatDate(l.txnDate)}</TD>
                    <TD className="max-w-[320px] whitespace-normal">{l.description}</TD>
                    <TD className="text-xs">{l.reference ?? '—'}{l.bankTxnId && l.bankTxnId !== l.reference ? <div>{l.bankTxnId}</div> : null}</TD>
                    <TD className={`text-right font-medium ${Number(l.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(l.amount, '')}</TD>
                    <TD className="text-right">{l.balance ? formatAmount(l.balance, '') : '—'}</TD>
                    <TD><StatusBadge status={l.status} />{l.match && <div className="mt-0.5 text-xs">{l.match.kind.replace('_', ' ').toLowerCase()}</div>}</TD>
                  </TR>
                ))}
                {!d.lines.length && <EmptyRow cols={7}>No transactions in this statement.</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...paged.pager} noun={['transaction', 'transactions']} />
          </div>
        </Card>
      )}
    </>
  );
}

export default function StatementsPage() {
  return <Suspense><Statements /></Suspense>;
}
