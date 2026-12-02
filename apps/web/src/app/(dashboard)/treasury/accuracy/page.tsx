'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ForecastAccuracy, ForecastSnapshotRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const pct = (v: string | null) => (v === null ? '—' : `${Number(v).toFixed(2)}%`);
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** KPI 4.1: each week's frozen forecast of closing cash against the actual book cash at the end of that week. */
export default function AccuracyPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [asOf, setAsOf] = useState('');
  const acc = useQuery({ queryKey: ['treasury-accuracy', companyId], enabled: !!companyId, queryFn: () => api<ForecastAccuracy>(`/treasury/forecast-accuracy?companyId=${companyId}`) });
  const snaps = useQuery({ queryKey: ['treasury-snapshots', companyId], enabled: !!companyId, queryFn: () => api<ForecastSnapshotRow[]>(`/treasury/snapshots?companyId=${companyId}`) });
  const freeze = useMutation({
    mutationFn: () => api('/treasury/snapshots', { method: 'POST', body: JSON.stringify({ companyId, asOf: asOf || undefined }) }),
    onSuccess: () => { setAsOf(''); qc.invalidateQueries({ queryKey: ['treasury-snapshots'] }); qc.invalidateQueries({ queryKey: ['treasury-accuracy'] }); },
  });
  const err = acc.error ?? snaps.error ?? freeze.error;
  const ccy = acc.data?.currency ?? 'KES';
  const weeks = [...(acc.data?.weeks ?? [])].reverse();
  return (
    <>
      <PageTitle title="Forecast accuracy" crumbs={[{ label: 'Treasury' }, { label: 'Forecast accuracy' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 space-y-6 xl:col-span-8">
          <Card>
            <CardHeader title="By month" subtitle="Differences and actual balances of the weeks ending in the month are added before dividing" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Month</TH><TH className="text-right">Weeks</TH><TH className="text-right">Total difference</TH><TH className="text-right">Total actual</TH><TH className="text-right">Accuracy</TH></tr></THead>
                <tbody>
                  {[...(acc.data?.months ?? [])].reverse().map((m) => (
                    <TR key={m.month}><TD>{monthName(m.month)}</TD><TD className="text-right">{m.weeks}</TD><TD className="text-right">{formatAmount(m.absError, ccy)}</TD><TD className="text-right">{formatAmount(m.actual, ccy)}</TD><TD className="text-right font-semibold">{pct(m.accuracy)}</TD></TR>
                  ))}
                  {!acc.isLoading && !acc.data?.months.length && <EmptyRow cols={5}>No week has ended since the first snapshot.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="By week" subtitle="Forecast: closing cash for the snapshot's first week. Actual: book cash in the bank accounts at the end of that week." />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Week of</TH><TH className="text-right">Forecast</TH><TH className="text-right">Actual</TH><TH className="text-right">Difference</TH><TH className="text-right">Accuracy</TH></tr></THead>
                <tbody>
                  {weeks.map((w) => (
                    <TR key={w.asOf}>
                      <TD>{formatDate(w.asOf)}<div className="text-xs text-dark-5">ends {formatDate(w.weekEnd)}</div></TD>
                      <TD className="text-right">{formatAmount(w.forecast, ccy)}</TD>
                      <TD className="text-right">{w.actual === null ? <span className="text-xs text-dark-5">week not over</span> : formatAmount(w.actual, ccy)}</TD>
                      <TD className="text-right">{formatAmount(w.difference, ccy)}</TD>
                      <TD className="text-right">{pct(w.accuracy)}</TD>
                    </TR>
                  ))}
                  {!acc.isLoading && !weeks.length && <EmptyRow cols={5}>No snapshots yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
        <div className="col-span-12 space-y-6 xl:col-span-4">
          <Card>
            <CardHeader title="Freeze a forecast" subtitle="The worker freezes the 13-week forecast every Monday. A missed earlier week can be frozen from today's records." />
            <CardBody className="space-y-3 text-sm">
              <label className="block">Week starting (a Monday; leave empty for this week)<input className="input mt-1" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></label>
              <Button disabled={freeze.isPending} onClick={() => freeze.mutate()}>Freeze</Button>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Snapshots" subtitle="Frozen forecasts never change" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Week of</TH><TH className="text-right">Week 1 closing</TH><TH>How</TH></tr></THead>
                <tbody>
                  {snaps.data?.map((s) => <TR key={s.id}><TD>{formatDate(s.asOf)}</TD><TD className="text-right">{formatAmount(s.week1Closing, s.currency)}</TD><TD><StatusBadge status={s.kind} /></TD></TR>)}
                  {!snaps.isLoading && !snaps.data?.length && <EmptyRow cols={3}>None yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
      </div>
    </>
  );
}
