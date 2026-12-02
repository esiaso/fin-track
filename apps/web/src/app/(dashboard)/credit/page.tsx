'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CreditAccountRow, CreditReview, CREDIT_STATUS_LABEL } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** Credit accounts: limit, exposure and status per payer, suspended first, plus limits waiting for a second person. */
export default function CreditAccountsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const accounts = useQuery({ queryKey: ['credit-accounts', companyId], enabled: !!companyId, queryFn: () => api<CreditAccountRow[]>(`/credit/accounts?companyId=${companyId}`) });
  const reviews = useQuery({ queryKey: ['credit-reviews', companyId], enabled: !!companyId, queryFn: () => api<CreditReview[]>(`/credit/reviews?companyId=${companyId}&status=DRAFT`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['credit-accounts'] }); qc.invalidateQueries({ queryKey: ['credit-reviews'] }); };
  const evaluate = useMutation({ mutationFn: () => api('/credit/evaluate', { method: 'POST', body: JSON.stringify({ companyId }) }), onSuccess: refresh });
  const decide = useMutation({ mutationFn: ({ id, approve }: { id: string; approve: boolean }) => api(`/credit/reviews/${id}/${approve ? 'approve' : 'reject'}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) }), onSuccess: () => { setNote(''); refresh(); } });
  const err = accounts.error ?? reviews.error ?? evaluate.error ?? decide.error;
  const rows = accounts.data ?? [];
  const count = (s: string) => rows.filter((r) => r.status === s).length;

  return (
    <>
      <PageTitle title="Credit accounts" crumbs={[{ label: 'Credit control' }, { label: 'Credit accounts' }]} action={<Button variant="outline" disabled={evaluate.isPending} onClick={() => evaluate.mutate()}>{evaluate.isPending ? 'Re-checking…' : 'Re-check all accounts'}</Button>} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        {(['SUSPENDED', 'WATCH', 'ACTIVE'] as const).map((s) => (
          <Card key={s}><CardBody className="flex items-center justify-between"><span className="text-sm text-dark-5">{CREDIT_STATUS_LABEL[s]}</span><span className="text-2xl font-bold">{count(s)}</span></CardBody></Card>
        ))}
      </div>
      {!!reviews.data?.length && (
        <Card className="mb-6">
          <CardHeader title="Credit limits waiting for approval" subtitle="A limit applies only once someone other than the proposer approves it. Rejecting needs a reason." />
          <CardBody className="pb-0"><input className="input" placeholder="Decision note (required to reject)" value={note} onChange={(e) => setNote(e.target.value)} /></CardBody>
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Payer</TH><TH className="text-right">Proposed limit</TH><TH>Next review</TH><TH>Assessment</TH><TH>Proposed by</TH><TH /></tr></THead>
              <tbody>
                {reviews.data.map((r) => (
                  <TR key={r.id}>
                    <TD><Link className="text-primary" href={`/credit/accounts/${r.payerId}`}>{r.payer?.code} {r.payer?.name}</Link></TD>
                    <TD className="text-right">{formatAmount(r.creditLimit)}</TD>
                    <TD>{formatDate(r.reviewDate)}</TD>
                    <TD className="max-w-[280px] truncate" title={r.assessment}>{r.assessment}</TD>
                    <TD>{r.proposedByName}<div className="text-xs text-dark-5">{formatDate(r.proposedAt)}</div></TD>
                    <TD className="space-x-1 text-right">
                      <Button size="sm" variant="success" disabled={decide.isPending} onClick={() => decide.mutate({ id: r.id, approve: true })}>Approve</Button>
                      <Button size="sm" variant="outline" disabled={note.length < 3 || decide.isPending} onClick={() => decide.mutate({ id: r.id, approve: false })}>Reject</Button>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      )}
      <Card>
        <CardHeader title="Payer accounts" subtitle="Exposure is the open balance plus unbilled work in progress. Status changes are sent to CliniTrack." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Payer</TH><TH>Status</TH><TH className="text-right">Limit</TH><TH className="text-right">Exposure</TH><TH className="text-right">Used</TH><TH className="text-right">Oldest overdue</TH><TH>Next review</TH></tr></THead>
            <tbody>
              {rows.map((a) => (
                <TR key={a.id}>
                  <TD><Link className="text-primary" href={`/credit/accounts/${a.payerId}`}>{a.payer.code}</Link> <span className="text-dark-5">{a.payer.name}</span>{a.pendingReviews > 0 && <div className="text-xs text-amber">Limit waiting for approval</div>}</TD>
                  <TD><StatusBadge status={a.status} label={CREDIT_STATUS_LABEL[a.status]} /><div className="mt-1 max-w-[220px] truncate text-xs text-dark-5" title={a.statusReason}>{a.statusReason}</div></TD>
                  <TD className="text-right">{a.creditLimit ? formatAmount(a.creditLimit, a.currency) : <span className="text-dark-5">No limit</span>}</TD>
                  <TD className="text-right">{formatAmount(a.exposure, a.currency)}</TD>
                  <TD className="text-right">{a.utilisationPct ? `${a.utilisationPct}%` : '—'}</TD>
                  <TD className="text-right">{a.oldestDaysPastDue ? `${a.oldestDaysPastDue} days` : '—'}</TD>
                  <TD className={a.reviewOverdue ? 'text-red' : ''}>{a.reviewDate ? formatDate(a.reviewDate) : '—'}{a.reviewOverdue && <div className="text-xs">Review overdue</div>}</TD>
                </TR>
              ))}
              {!accounts.isLoading && !rows.length && <EmptyRow cols={7}>No payers yet.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
