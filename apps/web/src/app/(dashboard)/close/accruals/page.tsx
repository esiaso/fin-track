'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AccrualPreview, AccrualRunDetail, AccrualRunRow, api, Period } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const qty = (v: string) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 });

export default function AccrualsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const periods = useQuery({ queryKey: ['periods', companyId], enabled, queryFn: () => api<Period[]>(`/periods?companyId=${companyId}`) });
  const [periodId, setPeriodId] = useState('');
  useEffect(() => {
    if (!periods.data || periods.data.some((p) => p.id === periodId)) return;
    const today = new Date().toISOString().slice(0, 10);
    const open = periods.data.filter((p) => p.status === 'OPEN');
    setPeriodId((open.find((p) => p.endDate.slice(0, 10) < today) ?? open[open.length - 1] ?? periods.data[0])?.id ?? '');
  }, [periods.data, periodId]);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const preview = useQuery({ queryKey: ['accrual-preview', companyId, periodId], enabled: enabled && !!periodId, queryFn: () => api<AccrualPreview>(`/close/accruals/preview?companyId=${companyId}&periodId=${periodId}`) });
  const runs = useQuery({ queryKey: ['accrual-runs', companyId], enabled, queryFn: () => api<AccrualRunRow[]>(`/close/accruals?companyId=${companyId}`) });
  const detail = useQuery({ queryKey: ['accrual-run', openRun], enabled: !!openRun, queryFn: () => api<AccrualRunDetail>(`/close/accruals/${openRun}`) });
  const refresh = () => ['accrual-preview', 'accrual-runs', 'accrual-run', 'close-checklist'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const prepare = useMutation({ mutationFn: () => api<AccrualRunRow>('/close/accruals', { method: 'POST', body: JSON.stringify({ companyId, periodId }) }), onSuccess: (r) => { setOpenRun(r.id); refresh(); } });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const err = periods.error ?? preview.error ?? runs.error ?? detail.error ?? prepare.error ?? act.error;
  const pv = preview.data;
  const live = runs.data?.find((r) => r.periodId === periodId && (r.status === 'DRAFT' || r.status === 'POSTED'));

  return (
    <>
      <PageTitle
        title="Received not invoiced"
        crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Received not invoiced' }]}
        action={
          <select className="input w-auto" aria-label="Period" value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
            {periods.data?.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.status.replace('_', ' ').toLowerCase()}</option>)}
          </select>
        }
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}

      <Card>
        <CardHeader
          title={pv ? `Goods and services received and not invoiced at ${formatDate(pv.asOf)}` : 'Goods and services received and not invoiced'}
          subtitle="Received (net of returns) minus invoiced on posted supplier invoices, both by document date up to the period end, at the PO price before VAT. The accrual posts at the period end and reverses on the next day."
          action={
            <div className="flex flex-wrap items-center gap-3">
              {pv?.totalBase ? <span className="text-sm text-dark-5">Total <b className="text-dark dark:text-white">{formatAmount(pv.totalBase)}</b></span> : null}
              {live ? <span className="text-sm">{live.runNo} is {live.status.toLowerCase()}</span> : <Button disabled={!pv?.lines.length || (pv?.problems.length ?? 0) > 0 || pv?.period.status !== 'OPEN' || prepare.isPending} onClick={() => prepare.mutate()}>Prepare accrual</Button>}
            </div>
          }
        />
        {pv?.problems.length ? (
          <CardBody>
            <div className="rounded-[7px] bg-amber-soft px-4 py-3 text-sm text-dark dark:text-white">
              {pv.problems.join('. ')}. Fix this first (<Link className="font-medium text-primary" href="/fx/rates">Exchange rates</Link>), then prepare the accrual.
            </div>
          </CardBody>
        ) : null}
        <div className="mt-4">
          <Table>
            <THead><tr><TH>PO line</TH><TH>Supplier and item</TH><TH>Account</TH><TH className="text-right">Received</TH><TH className="text-right">Invoiced</TH><TH className="text-right">To accrue</TH><TH className="text-right">Price</TH><TH className="text-right">Amount</TH></tr></THead>
            <tbody>
              {(pv?.lines ?? []).map((l) => (
                <TR key={l.poLineId}>
                  <TD className="font-medium text-dark dark:text-white">{l.poNumber}/{l.lineRef}</TD>
                  <TD className="max-w-[280px] whitespace-normal">{l.supplierName}<div className="text-xs">{l.description}</div></TD>
                  <TD>{l.accountCode || '—'}<div className="text-xs">{l.expenseKey}</div></TD>
                  <TD className="text-right tabular-nums">{qty(l.qtyReceived)}</TD>
                  <TD className="text-right tabular-nums">{qty(l.qtyInvoiced)}</TD>
                  <TD className="text-right font-medium tabular-nums">{qty(l.qtyAccrued)}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(l.unitPrice, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(l.amount, l.currency)}</TD>
                </TR>
              ))}
              {!preview.isLoading && !pv?.lines.length && <EmptyRow cols={8}>Nothing received and not invoiced at the period end.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className={openRun ? 'col-span-12 xl:col-span-5' : 'col-span-12'}>
          <CardHeader title="Accrual runs" subtitle="Prepared by one person (journal:create) and approved by another (journal:approve). Approval re-checks the figures." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Run</TH><TH>Period</TH><TH className="text-right">Total</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(runs.data ?? []).map((r) => (
                  <TR key={r.id} className={openRun === r.id ? 'bg-gray-1 dark:bg-white/[0.03]' : ''}>
                    <TD className="font-medium text-dark dark:text-white"><button className="hover:text-primary" onClick={() => setOpenRun(r.id)}>{r.runNo}</button></TD>
                    <TD>{r.periodCode}<div className="text-xs">{formatDate(r.asOfDate)}</div></TD>
                    <TD className="text-right tabular-nums">{formatAmount(r.totalBase)}</TD>
                    <TD><StatusBadge status={r.status} />{r.rejectReason && <div className="mt-0.5 max-w-[220px] whitespace-normal text-xs">{r.rejectReason}</div>}</TD>
                    <TD className="text-right">
                      {r.status === 'DRAFT' && (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/close/accruals/${r.id}/approve` })}>Approve & post</Button>
                          <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => { const reason = window.prompt('Reason for rejecting'); if (reason) act.mutate({ path: `/close/accruals/${r.id}/reject`, body: { reason } }); }}>Reject</Button>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={5}>No accrual runs yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        {openRun && detail.data ? (
          <Card className="col-span-12 xl:col-span-7">
            <CardHeader title={`${detail.data.runNo} · ${detail.data.periodCode ?? ''}`} subtitle={detail.data.journal ? `Posted ${detail.data.journal.journalNo ?? ''} on ${formatDate(detail.data.journal.journalDate)}, reversed ${detail.data.reversalJournal?.journalNo ?? ''} on ${formatDate(detail.data.reversalJournal?.journalDate)}` : 'Not posted'} action={<Button size="sm" variant="ghost" onClick={() => setOpenRun(null)}>Close</Button>} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>PO line</TH><TH>Supplier</TH><TH>Account</TH><TH className="text-right">Qty</TH><TH className="text-right">Amount</TH></tr></THead>
                <tbody>
                  {detail.data.lines.map((l) => (
                    <TR key={l.id}>
                      <TD className="font-medium text-dark dark:text-white">{l.poNumber}/{l.lineRef}<div className="text-xs font-normal">{l.description}</div></TD>
                      <TD>{l.supplier?.name}</TD>
                      <TD>{l.account?.code} <span className="text-xs">{l.account?.name}</span></TD>
                      <TD className="text-right tabular-nums">{qty(l.qtyAccrued)}</TD>
                      <TD className="text-right tabular-nums">{formatAmount(l.amount, l.currency)}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
            {detail.data.journal ? (
              <CardBody className="flex gap-4 text-sm">
                <Link className="font-medium text-primary" href={`/journals/${detail.data.journal.id}`}>Accrual journal</Link>
                {detail.data.reversalJournal ? <Link className="font-medium text-primary" href={`/journals/${detail.data.reversalJournal.id}`}>Reversal journal</Link> : null}
              </CardBody>
            ) : null}
          </Card>
        ) : null}
      </div>
    </>
  );
}
