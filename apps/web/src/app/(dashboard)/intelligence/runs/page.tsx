'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DOMAIN_LABEL, RuleQuality } from '@fintrack/shared';
import { api, IntelligenceOfficers, IntelligencePart, IntelligenceRun, IntelligenceRuns } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const PART: Record<string, string> = { anomalies: 'Anomalies', budget: 'Budget', cashFlow: 'Cash flow' };
const words = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const muted = 'text-dark-5 dark:text-dark-6';

export default function RunsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [asOf, setAsOf] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const runs = useQuery({
    queryKey: ['intelligence-runs', companyId], enabled, queryFn: () => api<IntelligenceRuns>(`/intelligence/runs?companyId=${companyId}`),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING') ? 3000 : false),
  });
  const officers = useQuery({ queryKey: ['intelligence-officers', companyId], enabled, queryFn: () => api<IntelligenceOfficers>(`/intelligence/officers?companyId=${companyId}`) });
  const quality = useQuery({ queryKey: ['intelligence-quality', companyId], enabled, queryFn: () => api<RuleQuality[]>(`/intelligence/quality?companyId=${companyId}`) });
  const start = useMutation({ mutationFn: () => api('/intelligence/runs', { method: 'POST', body: JSON.stringify({ companyId, ...(asOf ? { asOf } : {}) }) }), onSuccess: () => { setChosen(null); return qc.invalidateQueries({ queryKey: ['intelligence-runs'] }); } });
  const setOfficer = useMutation({ mutationFn: (x: { domain: string; userId: string | null }) => api<IntelligenceOfficers>('/intelligence/officers', { method: 'PUT', body: JSON.stringify({ companyId, ...x }) }), onSuccess: (d) => qc.setQueryData(['intelligence-officers', companyId], d) });
  const list = runs.data?.runs ?? [];
  const busy = list.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING');
  const run = list.find((r) => r.id === chosen) ?? list[0];
  const manage = !!officers.data?.canManage;
  const err = runs.error ?? officers.error ?? quality.error ?? start.error ?? setOfficer.error;
  return (
    <>
      <PageTitle title="Analyses and officers" crumbs={[{ label: 'Finance intelligence', href: '/intelligence' }, { label: 'Analyses' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {runs.data && !runs.data.configured && <p className="mb-4 rounded-lg bg-amber-soft p-4 text-sm text-amber">The analysis service is not set up on this server, so no analysis can run. The deployment guide says how to turn it on.</p>}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2 2xl:gap-7">
        <Card>
          <CardHeader title="Analyses" subtitle="One runs each day by itself" action={manage && runs.data?.configured ? (
            <div className="flex flex-wrap items-center gap-2"><input type="date" className="input w-auto" aria-label="Analyse as of" value={asOf} onChange={(e) => setAsOf(e.target.value)} /><Button disabled={busy || start.isPending} onClick={() => start.mutate()}>{busy ? 'Analysing…' : 'Analyse now'}</Button></div>
          ) : undefined} />
          <div className="scrollbar-thin mt-4 max-h-[480px] overflow-y-auto">
            <Table>
              <THead><tr><TH>Analysis</TH><TH>As of</TH><TH>Status</TH><TH className="text-right">New</TH><TH className="text-right">Seen again</TH></tr></THead>
              <tbody>
                {list.map((r) => (
                  <TR key={r.id} className={run?.id === r.id ? 'bg-gray-2 dark:bg-white/5' : ''}>
                    <TD><button type="button" className="font-medium text-primary hover:underline dark:text-primary-light" onClick={() => setChosen(r.id)}>{r.runNo}</button><div className={`text-xs ${muted}`}>{r.requestedByName}</div></TD>
                    <TD>{formatDate(r.asOf)}</TD><TD><StatusBadge status={r.status} label={r.status === 'PARTIAL' ? 'Partly done' : r.status === 'SUCCEEDED' ? 'Done' : undefined} /></TD><TD className="text-right">{r.raised}</TD><TD className="text-right">{r.refreshed}</TD>
                  </TR>
                ))}
                {!list.length && <EmptyRow cols={5}>{runs.isLoading ? 'Loading…' : 'No analysis has run yet.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        {run && <RunDetail run={run} />}
        <Card>
          <CardHeader title="Who gets new findings" subtitle="New findings go to this person. A finding about their own work stays unassigned." />
          <CardBody className="space-y-3 text-sm">
            {officers.data?.rows.map((r) => (
              <div key={r.domain} className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor={`officer-${r.domain}`} className="text-dark dark:text-white">{DOMAIN_LABEL[r.domain]}</label>
                {manage ? <select id={`officer-${r.domain}`} className="input w-64" value={r.officer?.id ?? ''} disabled={setOfficer.isPending} onChange={(e) => setOfficer.mutate({ domain: r.domain, userId: e.target.value || null })}><option value="">Nobody</option>{r.officer && !r.candidates.some((c) => c.id === r.officer!.id) && <option value={r.officer.id}>{r.officer.name}</option>}{r.candidates.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select> : <span className={muted}>{r.officer?.name ?? 'Nobody'}</span>}
              </div>
            ))}
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="How useful each check has been" subtitle="From closed findings: false alarms, and the share that was worth raising once ten are closed." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Check</TH><TH className="text-right">Raised</TH><TH className="text-right">Closed</TH><TH className="text-right">False</TH><TH className="text-right">Useful</TH></tr></THead>
              <tbody>
                {quality.data?.map((r) => <TR key={r.rule}><TD>{words(r.rule)}</TD><TD className="text-right">{r.raised}</TD><TD className="text-right">{r.closed}</TD><TD className="text-right">{r.falseAlarms}</TD><TD className="text-right">{r.usefulShare ? `${r.usefulShare}%` : '—'}</TD></TR>)}
                {!quality.data?.length && <EmptyRow cols={5}>{quality.isLoading ? 'Loading…' : 'No findings yet.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
      <p className={`mt-4 text-sm ${muted}`}>The smallest amount worth raising and the lowest cash balance allowed are set under <Link className="text-primary hover:underline dark:text-primary-light" href="/treasury/rules">Treasury rules</Link>.</p>
    </>
  );
}

function RunDetail({ run }: { run: IntelligenceRun }) {
  const parts = Object.entries(run.parts) as [string, IntelligencePart][];
  return (
    <Card>
      <CardHeader title={`${run.runNo}: agreed to the ledger`} subtitle="A part is analysed only when its records add up to the ledger" />
      <CardBody className="space-y-6 text-sm text-dark dark:text-white">
        {run.error && <p className="rounded-lg bg-red-soft p-3 text-red">{run.error}</p>}
        {!parts.length && !run.error && <p className={muted}>Waiting to start.</p>}
        {parts.map(([name, p]) => (
          <section key={name}>
            <div className="flex items-center justify-between"><h3 className="font-semibold">{PART[name] ?? name}</h3><StatusBadge status={p.status} label={{ OK: 'Done', FAILED: 'Not done', SKIPPED: 'Not needed' }[p.status]} /></div>
            {p.reason && <p className="mt-2">{p.reason}</p>}
            <ul className="mt-2 space-y-1.5">{p.controls.map((c) => <li key={c.name} className="flex flex-wrap justify-between gap-x-4"><span className={muted}>{c.name}</span><span>{c.ledger === null ? (c.ties ? 'Agrees' : 'Does not agree') : c.ties ? `${formatAmount(c.ledger, '')}, agrees` : `ledger ${formatAmount(c.ledger, '')}, records ${formatAmount(c.used, '')}`}</span></li>)}</ul>
            {!!Object.keys(p.counts).length && <p className={`mt-2 text-xs ${muted}`}>Read: {Object.entries(p.counts).map(([k, n]) => `${n.toLocaleString('en-KE')} ${k}`).join(', ')}.</p>}
            {p.notes.map((n) => <p key={n} className={`mt-1 text-xs ${muted}`}>{n}</p>)}
            {p.refused.map((r, i) => <p key={i} className="mt-1 text-xs text-red">Result refused ({words(r.rule)}): {r.problem}.</p>)}
          </section>
        ))}
      </CardBody>
    </Card>
  );
}
