'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, DepreciationPreview, DepreciationRunDetail, DepreciationRunRow, Period } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function DepreciationPage() {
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
  useEffect(() => {
    const r = new URLSearchParams(window.location.search).get('run');
    if (r) setOpenRun(r);
  }, []);
  const preview = useQuery({ queryKey: ['depreciation-preview', companyId, periodId], enabled: enabled && !!periodId, queryFn: () => api<DepreciationPreview>(`/assets/depreciation/preview?companyId=${companyId}&periodId=${periodId}`) });
  const runs = useQuery({ queryKey: ['depreciation-runs', companyId], enabled, queryFn: () => api<DepreciationRunRow[]>(`/assets/depreciation?companyId=${companyId}`) });
  const detail = useQuery({ queryKey: ['depreciation-run', openRun], enabled: !!openRun, queryFn: () => api<DepreciationRunDetail>(`/assets/depreciation/${openRun}`) });
  const refresh = () => ['depreciation-preview', 'depreciation-runs', 'depreciation-run', 'assets', 'asset', 'close-checklist'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const prepare = useMutation({ mutationFn: () => api<DepreciationRunRow>('/assets/depreciation', { method: 'POST', body: JSON.stringify({ companyId, periodId }) }), onSuccess: (r) => { setOpenRun(r.id); refresh(); } });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const err = periods.error ?? preview.error ?? runs.error ?? detail.error ?? prepare.error ?? act.error;
  const pv = preview.data;
  const live = runs.data?.find((r) => r.periodId === periodId && (r.status === 'DRAFT' || r.status === 'POSTED'));

  return (
    <>
      <PageTitle
        title="Depreciation"
        crumbs={[{ label: 'Fixed assets', href: '/assets' }, { label: 'Depreciation' }]}
        action={
          <select className="input w-auto" aria-label="Period" value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
            {periods.data?.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.status.replace('_', ' ').toLowerCase()}</option>)}
          </select>
        }
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}

      <Card>
        <CardHeader
          title={pv ? `Depreciation due to ${formatDate(pv.asOf)}` : 'Depreciation due'}
          subtitle="Every asset in use, from the day after it was last depreciated (or its in-service date, pro rata by days) to the period end, catching up any missed months. Posted at the period end by facility and category."
          action={
            <div className="flex flex-wrap items-center gap-3">
              {pv && Number(pv.totalBase) > 0 ? <span className="text-sm text-dark-5">Total <b className="text-dark dark:text-white">{formatAmount(pv.totalBase)}</b></span> : null}
              {live ? <span className="text-sm">{live.runNo} is {live.status.toLowerCase()}</span> : <Button disabled={!pv?.lines.length || pv?.period.status !== 'OPEN' || prepare.isPending} onClick={() => prepare.mutate()}>Prepare depreciation</Button>}
            </div>
          }
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Asset</TH><TH>Category</TH><TH>Facility</TH><TH>From</TH><TH>To</TH><TH className="text-right">Months</TH><TH className="text-right">Depreciated before</TH><TH className="text-right">Charge</TH></tr></THead>
            <tbody>
              {(pv?.lines ?? []).map((l) => (
                <TR key={l.assetId}>
                  <TD className="font-medium text-dark dark:text-white"><Link className="hover:text-primary" href={`/assets/${l.assetId}`}>{l.assetNo}</Link><div className="text-xs font-normal">{l.description}</div></TD>
                  <TD>{l.category}</TD>
                  <TD>{l.facility}</TD>
                  <TD>{formatDate(l.fromDate)}</TD>
                  <TD>{formatDate(l.toDate)}</TD>
                  <TD className="text-right tabular-nums">{l.months}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(l.accumulatedBefore, '')}</TD>
                  <TD className="text-right font-medium tabular-nums">{formatAmount(l.amount, '')}</TD>
                </TR>
              ))}
              {!preview.isLoading && !pv?.lines.length && <EmptyRow cols={8}>No depreciation due to the period end.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className={openRun ? 'col-span-12 xl:col-span-5' : 'col-span-12'}>
          <CardHeader title="Depreciation runs" subtitle="Prepared by one person (asset:manage) and approved by another (asset:approve). Approval re-checks the figures." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Run</TH><TH>Period</TH><TH className="text-right">Assets</TH><TH className="text-right">Total</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(runs.data ?? []).map((r) => (
                  <TR key={r.id} className={openRun === r.id ? 'bg-gray-1 dark:bg-white/[0.03]' : ''}>
                    <TD className="font-medium text-dark dark:text-white"><button className="hover:text-primary" onClick={() => setOpenRun(r.id)}>{r.runNo}</button></TD>
                    <TD>{r.periodCode}<div className="text-xs">{formatDate(r.asOfDate)}</div></TD>
                    <TD className="text-right tabular-nums">{r.assets}</TD>
                    <TD className="text-right tabular-nums">{formatAmount(r.totalBase)}</TD>
                    <TD><StatusBadge status={r.status} />{r.rejectReason && <div className="mt-0.5 max-w-[220px] whitespace-normal text-xs">{r.rejectReason}</div>}</TD>
                    <TD className="text-right">
                      {r.status === 'DRAFT' && (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/assets/depreciation/${r.id}/approve` })}>Approve & post</Button>
                          <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => { const reason = window.prompt('Reason for rejecting'); if (reason) act.mutate({ path: `/assets/depreciation/${r.id}/reject`, body: { reason } }); }}>Reject</Button>
                        </div>
                      )}
                    </TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={6}>No depreciation runs yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        {openRun && detail.data ? (
          <Card className="col-span-12 xl:col-span-7">
            <CardHeader title={`${detail.data.runNo} · ${detail.data.periodCode ?? ''}`} subtitle={detail.data.journal ? `Posted ${detail.data.journal.journalNo ?? ''} on ${formatDate(detail.data.journal.journalDate)}` : 'Not posted'} action={<Button size="sm" variant="ghost" onClick={() => setOpenRun(null)}>Close</Button>} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Asset</TH><TH>Category</TH><TH>Facility</TH><TH>Period covered</TH><TH className="text-right">Charge</TH></tr></THead>
                <tbody>
                  {detail.data.lines.map((l) => (
                    <TR key={l.id}>
                      <TD className="font-medium text-dark dark:text-white"><Link className="hover:text-primary" href={`/assets/${l.assetId}`}>{l.assetNo}</Link><div className="text-xs font-normal">{l.description}</div></TD>
                      <TD>{l.category}</TD>
                      <TD>{l.facility}</TD>
                      <TD>{formatDate(l.fromDate)} to {formatDate(l.toDate)}</TD>
                      <TD className="text-right tabular-nums">{formatAmount(l.amount, '')}</TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
            {detail.data.journal ? (
              <CardBody className="text-sm"><Link className="font-medium text-primary" href={`/journals/${detail.data.journal.id}`}>Depreciation journal</Link></CardBody>
            ) : null}
          </Card>
        ) : null}
      </div>
    </>
  );
}
