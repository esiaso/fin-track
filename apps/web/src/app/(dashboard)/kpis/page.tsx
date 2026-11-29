'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Award, Gavel, Target, Users } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, KPI_ROLE_LABEL, KpiRole, ScorecardRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatDate } from '@/lib/utils';

const ROLES: KpiRole[] = ['DEBT_MANAGER', 'DEBT_OFFICER', 'CLAIMS_MANAGER', 'CLAIMS_OFFICER'];
const RATING_COLOR: Record<string, string> = { EXCEEDS: '#22AD5C', MEETS: '#0B65B9', PARTLY_MEETS: '#FF9C55', BELOW: '#F23030' };
const teamName = (role: KpiRole) => (role.startsWith('CLAIMS') ? 'Claims team' : 'Collections team');
const monthStart = (d = new Date()) => new Date(Date.UTC(d.getFullYear(), d.getMonth(), 1)).toISOString().slice(0, 10);
const monthEnd = (d = new Date()) => new Date(Date.UTC(d.getFullYear(), d.getMonth() + 1, 0)).toISOString().slice(0, 10);

export default function Scorecards() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [role, setRole] = useState<string>('');
  const [gen, setGen] = useState({ role: 'DEBT_OFFICER' as KpiRole, periodFrom: monthStart(), periodTo: monthEnd() });
  const list = useQuery({ queryKey: ['kpi-scorecards', companyId, role], enabled, queryFn: () => api<ScorecardRow[]>(`/kpis/scorecards?companyId=${companyId}${role ? `&role=${role}` : ''}`) });
  const generate = useMutation({
    mutationFn: () => api<{ results: { scorecardId: string; skipped?: string }[] }>('/kpis/scorecards/generate', { method: 'POST', body: JSON.stringify({ companyId, ...gen }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['kpi-scorecards'] }),
  });
  const me = session.claims()?.sub;
  const rows = list.data ?? [];
  const latestFrom = rows[0]?.periodFrom;
  const latest = rows.filter((r) => r.periodFrom === latestFrom);
  const chart = useMemo(() => latest.filter((r) => r.totalScore !== null).map((r) => ({ name: r.subject?.name ?? teamName(r.role), score: Number(r.totalScore), rating: r.rating ?? 'BELOW' })).sort((a, b) => b.score - a.score), [latest]);
  const published = rows.filter((r) => r.status === 'PUBLISHED').length;
  const appeals = rows.reduce((a, r) => a + r.openAppeals, 0);
  const avg = chart.length ? chart.reduce((a, r) => a + r.score, 0) / chart.length : null;

  return (
    <>
      <PageTitle title="KPI scorecards" crumbs={[{ label: 'Performance' }, { label: 'Scorecards' }]} action={<ExportButtons section="KPI_SCORECARDS" params={latestFrom ? { from: latestFrom.slice(0, 10), to: latest[0]?.periodTo.slice(0, 10) } : {}} />} />
      {list.error || generate.error ? <div className="mb-4"><ErrorNotice error={list.error ?? generate.error} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Target} tone="#BE185D" label="Average score (latest period)" value={avg === null ? '—' : avg.toFixed(1)} hint={latestFrom ? `${formatDate(latestFrom)} to ${formatDate(latest[0]?.periodTo)}` : 'no scorecards yet'} />
        <Stat icon={Users} tone="#0B65B9" label="People and teams scored" value={String(latest.length)} hint="in the latest period" />
        <Stat icon={Award} tone="#22AD5C" label="Published" value={`${published} of ${rows.length}`} hint="published by a second person" />
        <Stat icon={Gavel} tone={appeals ? '#FF9C55' : '#22AD5C'} label="Open appeals" value={String(appeals)} hint="decided by someone other than the person scored" />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Scores, latest period" subtitle="Weighted score against approved targets; 100 = on target, each KPI capped. Colour shows the rating." />
          <CardBody className="h-[280px]">
            {chart.length ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                  <XAxis dataKey="name" tickLine={false} axisLine={false} fontSize={12} interval={0} />
                  <YAxis tickLine={false} axisLine={false} fontSize={12} domain={[0, (max: number) => Math.max(120, Math.ceil(max / 20) * 20)]} ticks={[0, 25, 50, 75, 100, 120]} />
                  <ReferenceLine y={100} stroke="#16345B" strokeDasharray="4 4" label={{ value: 'target', fontSize: 11, fill: '#6B7280', position: 'right' }} />
                  <Tooltip formatter={(v: number) => v.toFixed(1)} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                  <Bar dataKey="score" radius={[4, 4, 0, 0]} maxBarSize={44}>
                    {chart.map((c, i) => <Cell key={i} fill={RATING_COLOR[c.rating] ?? '#BE185D'} />)}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : <p className="pt-20 text-center text-sm">Generate scorecards once targets for the period are approved.</p>}
          </CardBody>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Compute scorecards" subtitle="Draft cards for everyone in the role, against the approved targets covering the period. Published cards are never recomputed." />
          <CardBody className="grid items-end gap-3 md:grid-cols-4 2xl:grid-cols-1">
            <div><label className="label">Role</label><select className="input" value={gen.role} onChange={(e) => setGen({ ...gen, role: e.target.value as KpiRole })}>{ROLES.map((r) => <option key={r} value={r}>{KPI_ROLE_LABEL[r]}</option>)}</select></div>
            <div><label className="label">From</label><input type="date" className="input" value={gen.periodFrom} onChange={(e) => setGen({ ...gen, periodFrom: e.target.value })} /></div>
            <div><label className="label">To</label><input type="date" className="input" value={gen.periodTo} onChange={(e) => setGen({ ...gen, periodTo: e.target.value })} /></div>
            <Button disabled={generate.isPending || !enabled} onClick={() => generate.mutate()}>{generate.isPending ? 'Computing…' : 'Compute'}</Button>
            {generate.data && <p className="text-xs md:col-span-4 2xl:col-span-1">{generate.data.results.length} scorecard(s) computed{generate.data.results.some((r) => r.skipped) ? '; published ones were left as they are' : ''}.</p>}
          </CardBody>
        </Card>

        <Card className="col-span-12">
          <CardHeader title="Scorecards" subtitle="Draft → reviewed (manual KPIs scored) → published by a second person → appeal window" action={
            <select className="input h-9 w-auto" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role"><option value="">All roles</option>{ROLES.map((r) => <option key={r} value={r}>{KPI_ROLE_LABEL[r]}</option>)}</select>
          } />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Person</TH><TH>Role</TH><TH>Period</TH><TH className="text-right">Score</TH><TH>Rating</TH><TH>Status</TH><TH>Appeals</TH><TH /></tr></THead>
              <tbody>
                {rows.map((r) => (
                  <TR key={r.id}>
                    <TD className="font-medium">{r.subject?.name ?? teamName(r.role)}{r.subjectUserId === me && <span className="ml-2 rounded-full bg-primary-soft px-2 py-0.5 text-xs text-primary">you</span>}</TD>
                    <TD>{KPI_ROLE_LABEL[r.role]}</TD>
                    <TD>{formatDate(r.periodFrom)} – {formatDate(r.periodTo)}</TD>
                    <TD className="text-right font-semibold">{r.totalScore ?? '—'}</TD>
                    <TD>{r.rating ? <StatusBadge status={r.rating} /> : '—'}</TD>
                    <TD><StatusBadge status={r.status} />{r.appealUntil && r.status === 'PUBLISHED' && <div className="mt-0.5 text-xs">appeals until {formatDate(r.appealUntil)}</div>}</TD>
                    <TD>{r.openAppeals ? <span className="rounded-full bg-amber-soft px-2.5 py-0.5 text-xs font-semibold text-amber">{r.openAppeals} open</span> : '—'}</TD>
                    <TD className="text-right"><Link href={`/kpis/${r.id}`} className="text-sm font-medium text-primary">Open</Link></TD>
                  </TR>
                ))}
                {!list.isLoading && !rows.length && <EmptyRow cols={8}>No scorecards yet. Approve targets on <Link className="text-primary" href="/kpis/targets">Targets & weights</Link>, then compute.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
