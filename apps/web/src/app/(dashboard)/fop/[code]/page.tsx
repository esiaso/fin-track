'use client';

import Link from 'next/link';
import { Suspense, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, FopDetail, fopValue } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const RAG_COLOR: Record<string, string> = { GREEN: '#22AD5C', AMBER: '#FF9C55', RED: '#F23030' };

function FopKpi() {
  const { code } = useParams<{ code: string }>();
  const search = useSearchParams();
  const facilityId = search.get('facilityId') ?? '';
  const { companyId } = useCompany();
  const [frequency, setFrequency] = useState('');
  const [period, setPeriod] = useState('');
  const q = new URLSearchParams({ companyId: companyId ?? '' });
  if (facilityId) q.set('facilityId', facilityId);
  if (frequency) q.set('frequency', frequency);
  if (period) q.set('period', period);
  const res = useQuery({ queryKey: ['fop-kpi', code, q.toString()], enabled: !!companyId, queryFn: () => api<FopDetail>(`/fop/kpis/${code}?${q}`) });
  const k = res.data?.definition;
  const r = res.data?.result;
  const chart = useMemo(() => (res.data?.history ?? []).filter((h) => h.value !== null).map((h) => ({ period: h.periodKey, value: Number(h.value), target: h.target === null ? null : Number(h.target), rag: h.rag })), [res.data]);
  const target = r?.target ? Number(r.target) : null;
  const misses = (r?.rows ?? []).filter((x) => x.ok === false).length;

  return (
    <>
      <PageTitle title={k ? `${k.ref} ${k.name}` : 'KPI'} crumbs={[{ label: 'Performance' }, { label: 'Finance operations KPIs', href: '/fop' }, { label: k?.ref ?? code }]} />
      {res.error ? <div className="mb-4"><ErrorNotice error={res.error} /></div> : null}
      {k && r && (
        <div className="grid grid-cols-12 gap-4 2xl:gap-7">
          <Card className="col-span-12 xl:col-span-5">
            <CardHeader title={r.status === 'AWAITING' ? 'Awaiting data' : fopValue(r.value, k.unit)} subtitle={`${r.periodKey} · ${formatDate(r.periodStart)} to ${formatDate(r.periodEnd)}${r.frozen ? ` · frozen ${formatDate(r.frozenAt)}` : ' · live, not yet frozen'}`} action={<StatusBadge status={r.status === 'AWAITING' ? 'AWAITING' : r.rag} label={r.status === 'AWAITING' ? 'Awaiting data' : r.rag === 'NO_TARGET' ? 'No target' : r.rag === 'NO_DATA' ? 'No data' : undefined} />} />
            <CardBody className="space-y-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div><p className="text-xs">Target</p><p className="font-medium text-dark dark:text-white">{r.target ? `${k.direction === 'LOWER' ? '≤' : '≥'} ${fopValue(r.target, k.unit)}` : 'No approved target'}</p>{r.amber && <p className="text-xs">amber band {fopValue(r.amber, k.unit)}</p>}</div>
                <div><p className="text-xs">Owner</p><p className="font-medium text-dark dark:text-white">{r.ownerName ?? 'Not named'}</p><p className="text-xs">{k.ownerRoleLabel}</p></div>
                {r.numerator !== null && <div><p className="text-xs">Numerator</p><p className="font-medium text-dark dark:text-white">{Number(r.numerator).toLocaleString('en-US')}</p></div>}
                {r.denominator !== null && <div><p className="text-xs">Denominator</p><p className="font-medium text-dark dark:text-white">{Number(r.denominator).toLocaleString('en-US')}</p></div>}
              </div>
              {r.note && <p className="text-xs">{r.note}</p>}
              {Object.keys(r.counts).length > 0 && <p className="text-xs">{Object.entries(r.counts).map(([a, b]) => `${a.replace(/([A-Z])/g, ' $1').toLowerCase()}: ${b}`).join(' · ')}</p>}
              <div className="flex flex-wrap items-end gap-3 border-t border-stroke pt-3 dark:border-stroke-dark">
                {k.frequencies.length > 1 && <div><label className="label">Frequency</label><select className="input h-9" value={frequency || r.frequency} onChange={(e) => { setFrequency(e.target.value); setPeriod(''); }}>{k.frequencies.map((f) => <option key={f} value={f}>{f.toLowerCase().replace('_', '-')}</option>)}</select></div>}
                <div><label className="label">Period</label><select className="input h-9" value={period || r.periodKey} onChange={(e) => setPeriod(e.target.value)}>{[...(res.data?.history ?? [])].reverse().map((h) => <option key={h.periodKey} value={h.periodKey}>{h.periodKey}{h.frozen ? '' : ' (live)'}</option>)}</select></div>
              </div>
            </CardBody>
          </Card>

          <Card className="col-span-12 xl:col-span-7">
            <CardHeader title="History" subtitle="Frozen results; the dashed line is the target in force for each period" />
            <CardBody className="h-[260px]">
              {chart.length ? (
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chart} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                    <XAxis dataKey="period" tickLine={false} axisLine={false} fontSize={12} />
                    <YAxis tickLine={false} axisLine={false} fontSize={12} />
                    <Tooltip />
                    {target !== null && <ReferenceLine y={target} stroke="#16345B" strokeDasharray="4 4" />}
                    <Line dataKey="target" stroke="#9CA3AF" strokeDasharray="4 4" dot={false} name="Target" />
                    <Line dataKey="value" stroke="#0B65B9" strokeWidth={2} name="Result" dot={(p: { cx: number; cy: number; payload: { rag: string | null }; index: number }) => <circle key={p.index} cx={p.cx} cy={p.cy} r={4} fill={RAG_COLOR[p.payload.rag ?? ''] ?? '#9CA3AF'} />} />
                  </LineChart>
                </ResponsiveContainer>
              ) : <p className="pt-20 text-center text-sm">No frozen periods yet. Results freeze {k.frequencies.includes('DAILY') ? 'a day' : 'a few days'} after each period ends.</p>}
            </CardBody>
          </Card>

          <Card className="col-span-12">
            <CardHeader title="Records behind the result" subtitle={r.rows?.length ? `${r.rows.length} record(s)${misses ? `, ${misses} counted against the KPI (listed first)` : ''}` : 'Nothing to list for this period'} />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Reference</TH><TH>Detail</TH><TH className="text-right">Value</TH><TH>Counts</TH></tr></THead>
                <tbody>
                  {(r.rows ?? []).map((x, i) => (
                    <TR key={`${x.ref}-${i}`}>
                      <TD className="font-medium">{x.ref}{x.label && <div className="text-xs font-normal">{x.label}</div>}</TD>
                      <TD className="max-w-[420px] whitespace-normal text-xs">{x.note ?? ''}</TD>
                      <TD className="text-right">{x.value === undefined ? '' : Number(x.value).toLocaleString('en-US')}</TD>
                      <TD>{x.ok === undefined ? '' : x.ok ? <StatusBadge status="GREEN" label="In favour" /> : <StatusBadge status="RED" label="Against" />}</TD>
                    </TR>
                  ))}
                  {!r.rows?.length && <EmptyRow cols={4}>{r.status === 'AWAITING' ? k.source.note : 'No records in this period.'}</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>

          <Card className="col-span-12 xl:col-span-7">
            <CardHeader title="Definition" subtitle={k.formula} />
            <CardBody className="space-y-2 text-sm">
              <p><span className="font-medium text-dark dark:text-white">Numerator:</span> {k.numerator}</p>
              <p><span className="font-medium text-dark dark:text-white">Denominator:</span> {k.denominator}</p>
              <p><span className="font-medium text-dark dark:text-white">Leaves out:</span> {k.exclusions}</p>
              <p><span className="font-medium text-dark dark:text-white">Data:</span> {k.source.note}</p>
            </CardBody>
          </Card>
          <Card className="col-span-12 xl:col-span-5">
            <CardHeader title="Owners and targets" action={<Link href="/fop/targets" className="text-sm font-medium text-primary">Manage</Link>} />
            <CardBody className="space-y-2 text-sm">
              {res.data!.owners.map((o) => <p key={o.id}>{o.name ?? o.userId}: {formatDate(o.effectiveFrom)} – {o.effectiveTo ? formatDate(o.effectiveTo) : 'now'}{o.facilityId ? ' (one facility)' : ''}</p>)}
              {!res.data!.owners.length && <p>No owner named yet.</p>}
              <div className="border-t border-stroke pt-2 dark:border-stroke-dark" />
              {res.data!.targets.slice(0, 6).map((t) => <p key={t.id}>{fopValue(t.target, k.unit)} (amber {fopValue(t.amber, k.unit)}) from {formatDate(t.effectiveFrom)} <StatusBadge status={t.status} className="ml-1" /></p>)}
              {!res.data!.targets.length && <p>No targets proposed yet.</p>}
            </CardBody>
          </Card>
        </div>
      )}
    </>
  );
}

export default function Page() {
  return <Suspense><FopKpi /></Suspense>;
}
