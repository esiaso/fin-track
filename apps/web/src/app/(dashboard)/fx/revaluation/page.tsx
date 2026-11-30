'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, FxExposure, FxRevaluationDetail, FxRevaluationRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** Last day of the previous month: the usual revaluation date. */
const lastMonthEnd = () => {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 0)).toISOString().slice(0, 10);
};
const signed = (v: string | null | undefined, ccy: string) => (v === null || v === undefined || v === '' ? '—' : formatAmount(v, ccy));
const tone = (v: string | null | undefined) => (!v ? '' : Number(v) > 0 ? 'text-green' : Number(v) < 0 ? 'text-red' : '');

export default function RevaluationPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [asOf, setAsOf] = useState(lastMonthEnd);
  const [open, setOpen] = useState<string | null>(null);
  const exposure = useQuery({ queryKey: ['fx-exposure', companyId, asOf], enabled: enabled && /^\d{4}-\d{2}-\d{2}$/.test(asOf), queryFn: () => api<FxExposure>(`/fx/exposure?companyId=${companyId}&asOf=${asOf}`) });
  const runs = useQuery({ queryKey: ['fx-revaluations', companyId], enabled, queryFn: () => api<FxRevaluationRow[]>(`/fx/revaluations?companyId=${companyId}`) });
  const detail = useQuery({ queryKey: ['fx-revaluation', open], enabled: !!open, queryFn: () => api<FxRevaluationDetail>(`/fx/revaluations/${open}`) });
  const refresh = () => ['fx-exposure', 'fx-revaluations', 'fx-revaluation'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const prepare = useMutation({ mutationFn: () => api<FxRevaluationRow>('/fx/revaluations', { method: 'POST', body: JSON.stringify({ companyId, asOfDate: asOf }) }), onSuccess: (r) => { setOpen(r.id); refresh(); } });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });

  const base = exposure.data?.baseCurrency ?? 'KES';
  const missing = (exposure.data?.currencies ?? []).filter((c) => !c.rate).map((c) => c.currency);
  const err = exposure.error ?? runs.error ?? detail.error ?? prepare.error ?? act.error;

  return (
    <>
      <PageTitle title="FX revaluation" crumbs={[{ label: 'General ledger', href: '/journals' }, { label: 'FX revaluation' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}

      <Card>
        <CardHeader
          title="Foreign-currency exposure"
          subtitle={`Bank, receivable, payable and other monetary balances in foreign currency, restated at the closing rate. The difference is unrealised: it is posted at the date and reversed the next day.`}
          action={
            <div className="flex flex-wrap items-end gap-3">
              <div><label className="label" htmlFor="fx-asof">As at</label><input id="fx-asof" type="date" className="input" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></div>
              <Button disabled={!exposure.data?.lines.length || missing.length > 0 || prepare.isPending} onClick={() => prepare.mutate()}>Prepare revaluation</Button>
            </div>
          }
        />
        {missing.length ? <CardBody><div className="rounded-[7px] bg-amber-soft px-4 py-3 text-sm text-dark dark:text-white">No approved closing rate for {missing.join(', ')} on or shortly before {formatDate(asOf)}. Approve one under <Link className="font-medium text-primary" href="/fx/rates">Exchange rates</Link> first.</div></CardBody> : null}
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Account</TH><TH>Currency</TH><TH className="text-right">Balance</TH><TH className="text-right">Booked ({base})</TH><TH className="text-right">Closing rate</TH><TH className="text-right">At closing rate</TH><TH className="text-right">Difference</TH></tr></THead>
            <tbody>
              {(exposure.data?.lines ?? []).map((l) => (
                <TR key={`${l.accountId}|${l.currency}`}>
                  <TD className="font-medium text-dark dark:text-white">{l.accountCode}<div className="text-xs font-normal">{l.accountName}</div></TD>
                  <TD>{l.currency}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(l.foreignBalance, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(l.bookBase, '')}</TD>
                  <TD className="text-right tabular-nums">{l.rate ? Number(l.rate).toFixed(4) : '—'}</TD>
                  <TD className="text-right tabular-nums">{l.revaluedBase ? formatAmount(l.revaluedBase, '') : '—'}</TD>
                  <TD className={`text-right font-medium tabular-nums ${tone(l.difference)}`}>{l.difference ? formatAmount(l.difference, '') : '—'}</TD>
                </TR>
              ))}
              {!exposure.isLoading && !exposure.data?.lines.length && <EmptyRow cols={7}>No foreign-currency balances at this date.</EmptyRow>}
            </tbody>
            {exposure.data?.lines.length ? (
              <tfoot><tr><td colSpan={6} className="px-4 py-3 text-right text-sm font-medium text-dark dark:text-white">Net unrealised difference</td><td className={`px-4 py-3 text-right font-semibold ${tone(exposure.data.netDifference)}`}>{signed(exposure.data.netDifference, base)}</td></tr></tfoot>
            ) : null}
          </Table>
        </div>
      </Card>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className={open ? 'col-span-12 xl:col-span-6' : 'col-span-12'}>
          <CardHeader title="Revaluations" subtitle="Prepared by one person and approved by another. Approval re-checks the balances and posts the revaluation and its reversal." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Revaluation</TH><TH>As at</TH><TH className="text-right">Net</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(runs.data ?? []).map((r) => (
                  <TR key={r.id} className={open === r.id ? 'bg-gray-1 dark:bg-white/[0.03]' : ''}>
                    <TD className="font-medium text-dark dark:text-white"><button className="hover:text-primary" onClick={() => setOpen(r.id)}>{r.revaluationNo}</button></TD>
                    <TD>{formatDate(r.asOfDate)}</TD>
                    <TD className={`text-right tabular-nums ${tone(r.netDifference)}`}>{formatAmount(r.netDifference, '')}</TD>
                    <TD><StatusBadge status={r.status} />{r.rejectReason && <div className="mt-0.5 max-w-[220px] whitespace-normal text-xs">{r.rejectReason}</div>}</TD>
                    <TD className="text-right">
                      {r.status === 'DRAFT' && (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/fx/revaluations/${r.id}/approve` })}>Approve & post</Button>
                          <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/fx/revaluations/${r.id}/reject`, body: { reason: 'Prepare again with current balances' } })}>Reject</Button>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={5}>No revaluations yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        {open && detail.data ? (
          <Card className="col-span-12 xl:col-span-6">
            <CardHeader title={`${detail.data.revaluationNo} · ${formatDate(detail.data.asOfDate)}`} subtitle={detail.data.journal ? `Posted ${detail.data.journal.journalNo ?? ''} on ${formatDate(detail.data.journal.journalDate)}, reversed ${detail.data.reversalJournal?.journalNo ?? ''} on ${formatDate(detail.data.reversalJournal?.journalDate)}` : 'Not posted'} action={<Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Close</Button>} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Account</TH><TH className="text-right">Balance</TH><TH className="text-right">Rate</TH><TH className="text-right">Difference</TH></tr></THead>
                <tbody>
                  {detail.data.lines.map((l) => (
                    <TR key={l.id}>
                      <TD className="font-medium text-dark dark:text-white">{l.account?.code} <span className="font-normal">{l.account?.name}</span></TD>
                      <TD className="text-right tabular-nums">{formatAmount(l.foreignBalance, l.currency)}</TD>
                      <TD className="text-right tabular-nums">{Number(l.rate).toFixed(4)}</TD>
                      <TD className={`text-right tabular-nums ${tone(l.difference)}`}>{formatAmount(l.difference, '')}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
            {detail.data.journal ? (
              <CardBody className="flex gap-4 text-sm">
                <Link className="font-medium text-primary" href={`/journals/${detail.data.journal.id}`}>Revaluation journal</Link>
                {detail.data.reversalJournal ? <Link className="font-medium text-primary" href={`/journals/${detail.data.reversalJournal.id}`}>Reversal journal</Link> : null}
              </CardBody>
            ) : null}
          </Card>
        ) : null}
      </div>
    </>
  );
}
