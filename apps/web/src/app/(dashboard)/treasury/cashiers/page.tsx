'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CashierSessionRow, TillRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const TENDER: Record<string, string> = { CASH: 'Cash', MPESA: 'M-PESA', CARD: 'Card' };
const CHECK: Record<string, string> = { SHORT: 'Short', OVER: 'Over', OK: 'OK', NO_STATEMENT: 'No statement' };
const tone = (c: string) => (c === 'OK' ? 'OK' : c === 'NO_STATEMENT' ? 'NO_DATA' : c === 'SHORT' ? 'BROKEN' : 'WARNING');

/** Cashier drawers and M-PESA and card tills: CliniTrack's session totals against receipts and statements. */
export default function CashiersPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [from, setFrom] = useState(iso(new Date(Date.now() - 13 * 86_400_000)));
  const [to, setTo] = useState(iso(new Date()));
  const [only, setOnly] = useState(true);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const range = `companyId=${companyId}&from=${from}&to=${to}`;
  const sessions = useQuery({ queryKey: ['cashier-sessions', companyId, from, to, only], enabled: !!companyId, queryFn: () => api<CashierSessionRow[]>(`/treasury/cashier-sessions?${range}${only ? '&exceptionsOnly=true' : ''}`) });
  const tills = useQuery({ queryKey: ['tills', companyId, from, to], enabled: !!companyId, queryFn: () => api<TillRow[]>(`/treasury/tills?${range}`) });
  const review = useMutation({ mutationFn: (id: string) => api(`/treasury/cashier-sessions/${id}/review`, { method: 'POST', body: JSON.stringify({ note: notes[id] }) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['cashier-sessions'] }) });
  const err = sessions.error ?? tills.error ?? review.error;

  return (
    <>
      <PageTitle title="Cashiers and tills" crumbs={[{ label: 'Treasury' }, { label: 'Cashiers and tills' }]} action={
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <input className="input h-9 w-40 py-1" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
          <input className="input h-9 w-40 py-1" type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          <label className="flex items-center gap-1"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />Exceptions only</label>
        </div>
      } />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="space-y-6">
        <Card>
          <CardHeader title="Cashier sessions" subtitle="Drawer: counted against what CliniTrack expected. Receipts: CliniTrack's expected total against the receipts FinTrack holds for the session. Within the tolerance in the treasury rules counts as OK." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Session</TH><TH>Tender</TH><TH className="text-right">Expected</TH><TH className="text-right">Counted</TH><TH>Drawer</TH><TH className="text-right">In FinTrack</TH><TH>Receipts</TH><TH>Review</TH></tr></THead>
              <tbody>
                {sessions.data?.map((s) => s.tenders.map((t, i) => (
                  <TR key={`${s.id}-${t.tender}`}>
                    {i === 0 && <TD rowSpan={s.tenders.length} className="align-top">
                      <span className="font-medium">{s.cashierName ?? s.cashierRef}</span> <StatusBadge status={s.status} />
                      <div className="text-xs text-dark-5">{s.facility?.code} · {formatDate(s.businessDate)}{s.tillRef ? ` · ${s.tillRef}` : ''} · {s.sessionId}{s.version > 1 ? ` (v${s.version})` : ''}</div>
                      {Number(s.shortage) !== 0 && <div className="text-xs text-red">Short {formatAmount(s.shortage, s.currency)}</div>}
                      {Number(s.overage) !== 0 && <div className="text-xs text-amber">Over {formatAmount(s.overage, s.currency)}</div>}
                    </TD>}
                    <TD>{TENDER[t.tender]}{t.receipts !== null && <div className="text-xs text-dark-5">{t.receipts} receipts</div>}</TD>
                    <TD className="text-right">{formatAmount(t.expected, s.currency)}</TD>
                    <TD className="text-right">{formatAmount(t.counted, s.currency)}</TD>
                    <TD><StatusBadge status={tone(t.drawer)} label={CHECK[t.drawer]} />{t.drawer !== 'OK' && <div className="text-xs text-dark-5">{formatAmount(t.drawerDifference, s.currency)}</div>}</TD>
                    <TD className="text-right">{formatAmount(t.inFinTrack, s.currency)}</TD>
                    <TD><StatusBadge status={tone(t.receiptsCheck)} label={CHECK[t.receiptsCheck]} />{t.receiptsCheck !== 'OK' && <div className="text-xs text-dark-5">{formatAmount(t.receiptsDifference, s.currency)}</div>}</TD>
                    {i === 0 && <TD rowSpan={s.tenders.length} className="align-top">
                      {s.reviewedAt ? <div className="max-w-[220px] text-xs"><span className="font-medium">{s.reviewedByName}</span> {formatDate(s.reviewedAt)}<div className="text-dark-5">{s.reviewNote}</div></div> : (
                        <div className="flex gap-1">
                          <input className="input h-8 w-44 py-1" placeholder="What was found" value={notes[s.id] ?? ''} onChange={(e) => setNotes({ ...notes, [s.id]: e.target.value })} />
                          <Button size="sm" disabled={review.isPending || (notes[s.id] ?? '').length < 3} onClick={() => review.mutate(s.id)}>Reviewed</Button>
                        </div>
                      )}
                    </TD>}
                  </TR>
                )))}
                {!sessions.isLoading && !sessions.data?.length && <EmptyRow cols={8}>{only ? 'No exceptions in these dates.' : 'No sessions in these dates.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card>
          <CardHeader title="M-PESA and card tills" subtitle="Per facility and day: counted at the tills, receipts in FinTrack, and money on the till or card statement" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Day</TH><TH>Facility</TH><TH>Tender</TH><TH className="text-right">Sessions</TH><TH className="text-right">Counted</TH><TH className="text-right">Receipts</TH><TH className="text-right">Statement</TH><TH>Check</TH></tr></THead>
              <tbody>
                {tills.data?.map((t) => (
                  <TR key={`${t.facility?.id}-${t.day}-${t.tender}`}>
                    <TD>{formatDate(t.day)}</TD><TD>{t.facility?.code}</TD><TD>{TENDER[t.tender] ?? t.tender}</TD><TD className="text-right">{t.sessions}</TD>
                    <TD className="text-right">{formatAmount(t.counted, '')}</TD><TD className="text-right">{formatAmount(t.receipts, '')}</TD><TD className="text-right">{formatAmount(t.statement, '')}</TD>
                    <TD><StatusBadge status={tone(t.check)} label={CHECK[t.check]} />{t.statementDifference && Number(t.statementDifference) !== 0 && <div className="text-xs text-dark-5">{formatAmount(t.statementDifference, '')}</div>}</TD>
                  </TR>
                ))}
                {!tills.isLoading && !tills.data?.length && <EmptyRow cols={8}>No till takings in these dates.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
