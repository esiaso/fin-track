'use client';

import Link from 'next/link';
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, downloadFile, DunningRunResult, LetterDetail, LetterRow, letterStep } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const STATUSES = ['', 'QUEUED', 'FAILED', 'SENT', 'PRINTED'];

/** Statements and reminder letters: the ladder runs daily, a person sends the emails and prints the rest. Every dispatch is logged. */
function Letters() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const params = useSearchParams();
  const [status, setStatus] = useState('');
  const [asOf, setAsOf] = useState(() => new Date().toISOString().slice(0, 10));
  const [open, setOpen] = useState<string | null>(params.get('open'));
  const [lastRun, setLastRun] = useState<DunningRunResult | null>(null);
  const [printErr, setPrintErr] = useState<unknown>(null);
  const list = useQuery({ queryKey: ['credit-letters', companyId, status], enabled: !!companyId, queryFn: () => api<{ emailEnabled: boolean; transport: string; letters: LetterRow[] }>(`/credit/letters?companyId=${companyId}${status ? `&status=${status}` : ''}`) });
  const detail = useQuery({ queryKey: ['credit-letter', open], enabled: !!open, queryFn: () => api<LetterDetail>(`/credit/letters/${open}`) });
  const refresh = () => qc.invalidateQueries({ queryKey: ['credit-letters'] });
  const run = useMutation({ mutationFn: () => api<DunningRunResult>('/credit/dunning/run', { method: 'POST', body: JSON.stringify({ companyId, asOf }) }), onSuccess: (r) => { setLastRun(r); refresh(); } });
  const send = useMutation({ mutationFn: () => api<{ sent: number; failed: number }>('/credit/letters/send', { method: 'POST', body: JSON.stringify({ companyId }) }), onSuccess: refresh });
  const print = useMutation({
    mutationFn: (ids?: string[]) => downloadFile('/credit/letters/print', 'letters.pdf', { method: 'POST', body: { companyId, ids } }),
    onMutate: () => setPrintErr(null), onError: setPrintErr, onSuccess: refresh,
  });
  const letters = list.data?.letters ?? [];
  const waitingEmail = letters.filter((l) => l.channel === 'EMAIL' && (l.status === 'QUEUED' || l.status === 'FAILED')).length;
  const waitingPrint = letters.filter((l) => l.channel === 'PRINT' && l.status === 'QUEUED').length;
  const err = list.error ?? detail.error ?? run.error ?? send.error ?? printErr;

  const paged = usePagedRows(letters, status);
  return (
    <>
      <PageTitle title="Letters" crumbs={[{ label: 'Credit control' }, { label: 'Letters' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 space-y-6 xl:col-span-8">
          <Card>
            <CardHeader title="Letter log" subtitle="Each item gets each step once. Payers with an active payment plan or an open promise to pay are paused." action={
              <select className="input w-40" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">{STATUSES.map((s) => <option key={s} value={s}>{s ? s.toLowerCase() : 'All statuses'}</option>)}</select>
            } />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Letter</TH><TH>Payer</TH><TH>Step</TH><TH className="text-right">Overdue</TH><TH>Channel</TH><TH>Status</TH><TH>Date</TH></tr></THead>
                <tbody>
                  {paged.rows.map((l) => (
                    <TR key={l.id} className={open === l.id ? 'bg-gray-1 dark:bg-white/5' : ''}>
                      <TD><button className="text-primary" onClick={() => setOpen(l.id)}>{l.letterNo}</button></TD>
                      <TD><Link className="text-primary" href={`/credit/accounts/${l.payerId}`}>{l.payer?.code}</Link></TD>
                      <TD>{letterStep(l.ruleCode)}<div className="text-xs text-dark-5">{l.itemCount} item{l.itemCount === 1 ? '' : 's'}</div></TD>
                      <TD className="text-right">{formatAmount(l.totalOverdue, l.currency)}</TD>
                      <TD><StatusBadge status={l.channel} label={l.channel === 'EMAIL' ? 'Email' : 'Print'} /></TD>
                      <TD><StatusBadge status={l.status} />{l.lastError && <div className="max-w-[180px] truncate text-xs text-red" title={l.lastError}>{l.lastError}</div>}</TD>
                      <TD>{formatDate(l.sentAt ?? l.printedAt ?? l.createdAt)}</TD>
                    </TR>
                  ))}
                  {!list.isLoading && !letters.length && <EmptyRow cols={7}>No letters. Run the ladder to produce today&apos;s letters.</EmptyRow>}
                </tbody>
              </Table>
              <Pager {...paged.pager} noun={['letter', 'letters']} />
            </div>
          </Card>
          {detail.data && (
            <Card>
              <CardHeader title={`${detail.data.letterNo}: ${detail.data.subject}`} subtitle={`${detail.data.template.name}, wording version ${detail.data.template.version}${detail.data.toEmail ? ` · to ${detail.data.toEmail}` : ''}`} action={<Button size="sm" variant="outline" disabled={print.isPending} onClick={() => print.mutate([detail.data!.id])}>Print PDF</Button>} />
              <CardBody><pre className="whitespace-pre-wrap font-sans text-sm">{detail.data.body}</pre></CardBody>
            </Card>
          )}
        </div>
        <div className="col-span-12 space-y-6 xl:col-span-4">
          <Card>
            <CardHeader title="Run the ladder" subtitle="Runs by itself daily; run it here to see today's letters now" />
            <CardBody className="space-y-3">
              <div className="flex gap-2">
                <input type="date" className="input" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As of" />
                <Button disabled={run.isPending} onClick={() => run.mutate()}>Run</Button>
              </div>
              {lastRun && <p className="text-sm">{lastRun.letters.length} new letter{lastRun.letters.length === 1 ? '' : 's'}{lastRun.pausedPayers.length ? `; paused for ${lastRun.pausedPayers.join(', ')}` : ''}.</p>}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Dispatch" subtitle={list.data?.emailEnabled ? `Email through ${list.data.transport}` : 'Email is not configured; print instead'} />
            <CardBody className="space-y-3">
              {list.data?.emailEnabled && <Button className="w-full" disabled={!waitingEmail || send.isPending} onClick={() => send.mutate()}>Send {waitingEmail} email letter{waitingEmail === 1 ? '' : 's'}</Button>}
              {send.data && <p className="text-sm">{send.data.sent} sent{send.data.failed ? `, ${send.data.failed} failed (will retry)` : ''}.</p>}
              <Button className="w-full" variant="outline" disabled={!waitingPrint || print.isPending} onClick={() => print.mutate(undefined)}>Print {waitingPrint} letter{waitingPrint === 1 ? '' : 's'} as PDF</Button>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}

export default function LettersPage() {
  return <Suspense><Letters /></Suspense>;
}
