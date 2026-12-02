'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, BankTransferRow, SendResult } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { formatAmount } from '@/lib/utils';

/**
 * Sending a released run through its bank connection (Increment 27), and what came back for each payment. Results
 * apply to the run by themselves; a payment the bank or M-PESA gave no clear answer for is settled here by hand.
 */
export function RunTransfers({ runType, runId, status, onChange }: { runType: 'AP' | 'PAYROLL'; runId: string; status: string; onChange: () => void }) {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [note, setNote] = useState<SendResult | null>(null);
  const q = useQuery({ queryKey: ['run-transfers', runId], enabled: !!companyId, queryFn: () => api<BankTransferRow[]>(`/banking/transfers?companyId=${companyId}&runId=${runId}`) });
  const done = () => { qc.invalidateQueries({ queryKey: ['run-transfers', runId] }); onChange(); };
  const send = useMutation({ mutationFn: () => api<SendResult>('/banking/send', { method: 'POST', body: JSON.stringify({ runType, runId }) }), onSuccess: (r) => { setNote(r); done(); } });
  const rows = q.data ?? [];
  if (!['EXECUTING', 'COMPLETED'].includes(status) && !rows.length) return null;
  return (
    <Card>
      <CardHeader title="Bank link" subtitle="Payments sent through the account's bank or M-PESA connection. Nothing is posted until each result comes back." action={status === 'EXECUTING' ? <Button size="sm" disabled={send.isPending} onClick={() => send.mutate()}>{send.isPending ? 'Sending…' : 'Send to bank'}</Button> : null} />
      {send.error ? <div className="px-4 pt-3 sm:px-6"><ErrorNotice error={send.error} /></div> : null}
      {note && (
        <CardBody className="text-sm" data-testid="send-result">
          Sent {note.sent}: {note.accepted} accepted, {note.rejected} refused{note.unknown ? `, ${note.unknown} with no clear answer` : ''}. {note.polls ? 'The bank is asked for results every few minutes.' : 'M-PESA sends each result when it is done.'}
        </CardBody>
      )}
      <div className="mt-2">
        <Table>
          <THead><tr><TH>Reference</TH><TH>Payee</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH>Receipt</TH></tr></THead>
          <tbody>
            {rows.map((t) => <TransferRow key={t.id} t={t} onDone={done} />)}
            {!rows.length && <EmptyRow cols={5}>{q.isLoading ? 'Loading…' : 'Not sent through a bank connection.'}</EmptyRow>}
          </tbody>
        </Table>
      </div>
    </Card>
  );
}

function TransferRow({ t, onDone }: { t: BankTransferRow; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [receipt, setReceipt] = useState('');
  const [reason, setReason] = useState('');
  const resolve = useMutation({
    mutationFn: (status: 'PAID' | 'FAILED') => api(`/banking/transfers/${t.id}/resolve`, { method: 'POST', body: JSON.stringify(status === 'PAID' ? { status, receipt } : { status, reason }) }),
    onSuccess: () => { setOpen(false); onDone(); },
  });
  return (
    <TR data-testid={`transfer-${t.reference}`}>
      <TD className="font-medium text-dark dark:text-white">{t.reference}<div className="text-xs font-normal text-dark-5">{t.provider === 'MPESA_DARAJA' ? 'M-PESA' : 'Equity Bank'}{t.providerRef ? ` · ${t.providerRef}` : ''}</div></TD>
      <TD className="text-xs">{t.payee}</TD>
      <TD className="text-right">{formatAmount(t.amount, t.currency === 'KES' ? '' : t.currency)}</TD>
      <TD>
        <StatusBadge status={t.needsAttention ? 'ATTENTION' : t.status} label={t.needsAttention ? 'Needs attention' : t.status === 'SUBMITTED' ? 'Awaiting result' : undefined} />
        {t.failureReason && <div className="mt-1 max-w-[220px] whitespace-normal text-xs text-amber">{t.failureReason}</div>}
        {t.lastError && t.status === 'SUBMITTED' && <div className="mt-1 max-w-[260px] whitespace-normal text-xs text-red">{t.lastError}</div>}
        {t.applyError && !t.appliedAt && <div className="mt-1 max-w-[260px] whitespace-normal text-xs text-red">Not applied yet: {t.applyError}</div>}
      </TD>
      <TD className="text-xs">
        {t.receipt ?? '—'}
        {t.status === 'SUBMITTED' && t.lastError && !open && <div><Button size="sm" variant="outline" className="mt-1" onClick={() => setOpen(true)}>Settle by hand</Button></div>}
        {open && (
          <div className="mt-2 space-y-2">
            {resolve.error ? <ErrorNotice error={resolve.error} /> : null}
            <input className="input h-8 py-0" placeholder="Receipt number" aria-label="Receipt number" value={receipt} onChange={(e) => setReceipt(e.target.value)} />
            <Button size="sm" variant="success" disabled={!receipt.trim() || resolve.isPending} onClick={() => resolve.mutate('PAID')}>Paid</Button>
            <input className="input h-8 py-0" placeholder="Why it failed" aria-label="Why it failed" value={reason} onChange={(e) => setReason(e.target.value)} />
            <Button size="sm" variant="outline" disabled={!reason.trim() || resolve.isPending} onClick={() => resolve.mutate('FAILED')}>Failed</Button>
          </div>
        )}
      </TD>
    </TR>
  );
}
