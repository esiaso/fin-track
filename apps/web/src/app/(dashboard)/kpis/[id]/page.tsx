'use client';

import { Fragment, use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, KPI_ROLE_LABEL, ScorecardDetail, ScoreLine } from '@/lib/api';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const UNIT: Record<string, string> = { PCT: '%', DAYS: ' days', RATE: '/day', AMOUNT: '' };
const show = (v: string | null, unit: string) => (v === null ? '—' : unit === 'AMOUNT' ? formatAmount(v, '') : `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}${UNIT[unit] ?? ''}`);

function ScoreBar({ score, cap }: { score: string | null; cap: string }) {
  if (score === null) return <span className="text-xs">not scored</span>;
  const s = Number(score);
  const tone = s >= 100 ? 'bg-green' : s >= 85 ? 'bg-blue' : s >= 70 ? 'bg-amber' : 'bg-red';
  return (
    <div className="flex min-w-[120px] items-center gap-2">
      <div className="relative h-2 flex-1 rounded-full bg-gray-2 dark:bg-white/10">
        <div className={`absolute inset-y-0 left-0 rounded-full ${tone}`} style={{ width: `${Math.min(100, (s / Number(cap)) * 100)}%` }} />
        <div className="absolute inset-y-[-3px] w-px bg-dark dark:bg-white" style={{ left: `${(100 / Number(cap)) * 100}%` }} title="target" />
      </div>
      <span className="w-12 text-right text-sm font-semibold">{s.toFixed(1)}</span>
    </div>
  );
}

export default function ScorecardPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const card = useQuery({ queryKey: ['kpi-scorecard', id], queryFn: () => api<ScorecardDetail>(`/kpis/scorecards/${id}`) });
  const [open, setOpen] = useState<string | null>(null);
  const [manual, setManual] = useState<Record<string, string>>({});
  const [note, setNote] = useState<string | null>(null);
  const [appeal, setAppeal] = useState({ kpiCode: '', reason: '', proposedActual: '' });
  const [decide, setDecide] = useState<Record<string, { note: string; actual: string }>>({});
  const refresh = () => ['kpi-scorecard', 'kpi-scorecards', 'kpi-appeals'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const post = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: () => { refresh(); setAppeal({ kpiCode: '', reason: '', proposedActual: '' }); } });
  const c = card.data;
  const me = session.claims()?.sub;
  const roles = (session.claims()?.roles ?? []).map((r) => r.role);
  const isManager = roles.some((r) => ['DEBT_MANAGER', 'CLAIMS_MANAGER'].includes(r));
  const isApprover = roles.some((r) => ['FINANCE_CONTROLLER', 'CHIEF_ACCOUNTANT'].includes(r));
  const mayAppeal = c && c.status === 'PUBLISHED' && (c.subjectUserId ? c.subjectUserId === me : isManager) && (!c.appealUntil || c.appealUntil.slice(0, 10) >= new Date().toISOString().slice(0, 10));
  const err = card.error ?? post.error;
  const lineOf = (lineId: string) => c?.lines.find((l) => l.id === lineId);

  return (
    <>
      <PageTitle
        title={c ? `${c.subject?.name ?? 'Team'} · ${KPI_ROLE_LABEL[c.role]}` : 'Scorecard'}
        crumbs={[{ label: 'Performance' }, { label: 'Scorecards', href: '/kpis' }, { label: c ? `${formatDate(c.periodFrom)} – ${formatDate(c.periodTo)}` : '…' }]}
        action={c && (
          <div className="flex flex-wrap items-center gap-2">
            {c.status === 'DRAFT' && isApprover && <Button variant="success" disabled={post.isPending} onClick={() => post.mutate({ path: `/kpis/scorecards/${id}/publish` })}>Publish</Button>}
          </div>
        )}
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {c && (
        <div className="grid grid-cols-12 gap-4 2xl:gap-7">
          <Card className="col-span-12 xl:col-span-4">
            <CardBody className="space-y-3 text-sm">
              <div className="flex items-end justify-between">
                <div><p className="text-dark-5 dark:text-dark-6">Weighted score</p><p className="text-4xl font-bold text-dark dark:text-white">{c.totalScore ?? '—'}</p></div>
                <div className="space-y-1 text-right">{c.rating && <StatusBadge status={c.rating} />}<div><StatusBadge status={c.status} /></div></div>
              </div>
              <p>Against <span className="font-medium text-dark dark:text-white">{c.targetSet.name}</span>{c.targetSet.decidedAt && <> approved {formatDate(c.targetSet.decidedAt)} by {c.people[c.targetSet.decidedBy ?? ''] ?? 'an approver'}</>}.{c.targetSet.fromDefaults && <span className="ml-1 text-amber">(default targets, approved as proposed)</span>}</p>
              <p>Prepared by {c.people[c.preparedBy] ?? '—'} on {formatDate(c.computedAt)}{c.publishedBy && <>; published by {c.people[c.publishedBy]} on {formatDate(c.publishedAt)}</>}.</p>
              {c.appealUntil && <p>Appeals open until <span className="font-medium text-dark dark:text-white">{formatDate(c.appealUntil)}</span>.</p>}
              <p className="text-xs">Scores: higher-is-better KPIs score actual ÷ target × 100; lower-is-better score target ÷ actual × 100; each is capped. A KPI with nothing to measure drops out and the remaining weights are re-based. Items still with the payer are not counted against collectors.</p>
              {c.status === 'DRAFT' && isManager && c.subjectUserId !== me && (
                <div className="space-y-2 border-t border-stroke pt-3 dark:border-stroke-dark">
                  <label className="label">Review note</label>
                  <textarea className="input min-h-[70px]" value={note ?? c.reviewNote ?? ''} onChange={(e) => setNote(e.target.value)} />
                  <Button size="sm" disabled={post.isPending} onClick={() => post.mutate({ path: `/kpis/scorecards/${id}/review`, body: { reviewNote: note ?? c.reviewNote ?? '', manual: Object.entries(manual).filter(([, v]) => v !== '').map(([kpiCode, actual]) => ({ kpiCode, actual })) } })}>Save review</Button>
                </div>
              )}
              {c.reviewNote && c.status !== 'DRAFT' && <p className="rounded-lg bg-gray-1 p-3 text-xs dark:bg-white/5">Review note: {c.reviewNote}</p>}
            </CardBody>
          </Card>

          <Card className="col-span-12 xl:col-span-8">
            <CardHeader title="KPIs" subtitle="Click a KPI for its definition and the records behind it" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>KPI</TH><TH className="text-right">Actual</TH><TH className="text-right">Target</TH><TH className="text-right">Weight</TH><TH>Score</TH></tr></THead>
                <tbody>
                  {c.lines.map((l: ScoreLine) => (
                    <Fragment key={l.id}>
                      <TR className="cursor-pointer hover:bg-gray-1 dark:hover:bg-white/[0.02]" onClick={() => setOpen(open === l.id ? null : l.id)}>
                        <TD className="max-w-[280px] whitespace-normal font-medium">{l.definition?.name ?? l.kpiCode}{l.manual && <span className="ml-2 rounded-full bg-amber-soft px-2 py-0.5 text-xs text-amber">reviewer</span>}{l.adjusted && <span className="ml-2 rounded-full bg-blue-soft px-2 py-0.5 text-xs text-blue">adjusted</span>}</TD>
                        <TD className="text-right">
                          {l.manual && c.status === 'DRAFT' && isManager && c.subjectUserId !== me
                            ? <input className="input h-8 w-20 text-right text-xs" inputMode="decimal" placeholder="0–100" value={manual[l.kpiCode] ?? l.actual ?? ''} onClick={(e) => e.stopPropagation()} onChange={(e) => setManual({ ...manual, [l.kpiCode]: e.target.value })} />
                            : show(l.actual, l.definition?.unit ?? 'PCT')}
                        </TD>
                        <TD className="text-right">{l.definition?.direction === 'LOWER' ? '≤ ' : '≥ '}{show(l.target, l.definition?.unit ?? 'PCT')}</TD>
                        <TD className="text-right">{l.weight}%</TD>
                        <TD><ScoreBar score={l.score} cap={l.cap} /></TD>
                      </TR>
                      {open === l.id && (
                        <tr className="border-b border-stroke bg-gray-1/60 dark:border-stroke-dark dark:bg-white/[0.02]">
                          <td colSpan={5} className="px-6 py-4 text-xs leading-relaxed">
                            <div className="grid gap-3 md:grid-cols-2">
                              <div className="space-y-1">
                                <p><b>Numerator:</b> {l.definition?.numerator} = {l.numerator ?? '—'}</p>
                                <p><b>Denominator:</b> {l.definition?.denominator} = {l.denominator ?? '—'}</p>
                                <p><b>Exclusions:</b> {l.definition?.exclusions}{l.excluded ? ` (${l.excluded} excluded)` : ''}</p>
                                <p><b>Attribution:</b> {l.definition?.attribution}</p>
                                {l.definition?.slaClock && <p><b>SLA clock:</b> {l.definition.slaClock}</p>}
                                <p><b>Cap:</b> {l.cap}</p>
                                {l.note && <p><b>Note:</b> {l.note}</p>}
                              </div>
                              <div>
                                {l.evidence?.counts && <p className="mb-1">{Object.entries(l.evidence.counts).map(([k, v]) => `${k}: ${typeof v === 'string' && /^-?\d+\.\d+$/.test(v) ? formatAmount(v, '') : v}`).join(' · ')}</p>}
                                {!!l.evidence?.sample?.length && (
                                  <ul className="space-y-0.5">
                                    {l.evidence.sample.map((s, i) => (
                                      <li key={i} className="flex justify-between gap-2"><span>{s.ok === undefined ? '•' : s.ok ? '✓' : '✗'} {s.ref}{s.note ? ` · ${s.note}` : ''}</span>{s.value && <span>{formatAmount(s.value, '')}</span>}</li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </Table>
            </div>
          </Card>

          <Card className="col-span-12 xl:col-span-7">
            <CardHeader title="Appeals" subtitle="Raised by the person scored within the window; decided by an approver who is neither the person scored nor the person appealing" />
            <CardBody className="space-y-3 text-sm">
              {c.appeals.map((a) => {
                const l = lineOf(a.lineId);
                const dd = decide[a.id] ?? { note: '', actual: a.proposedActual ?? '' };
                return (
                  <div key={a.id} className="rounded-lg border border-stroke p-3 dark:border-stroke-dark">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-dark dark:text-white">{l?.definition?.name ?? l?.kpiCode}</span>
                      <StatusBadge status={a.status} />
                    </div>
                    <p className="mt-1">{a.reason}</p>
                    <p className="mt-1 text-xs">Raised by {a.raisedByName ?? '—'} on {formatDate(a.createdAt)} · actual {a.beforeActual ?? '—'} (score {a.beforeScore ?? '—'}){a.proposedActual && <> · proposes {a.proposedActual}</>}</p>
                    {a.status !== 'OPEN' && <p className="mt-1 text-xs">{a.status === 'ACCEPTED' ? `Accepted: actual ${a.afterActual}, score ${a.afterScore}` : 'Rejected'} by {a.decidedByName} on {formatDate(a.decidedAt)}. {a.decisionNote}</p>}
                    {a.status === 'OPEN' && isApprover && a.raisedBy !== me && c.subjectUserId !== me && (
                      <div className="mt-2 grid items-end gap-2 sm:grid-cols-[1fr_100px_auto_auto]">
                        <input className="input h-9" placeholder="Decision note" value={dd.note} onChange={(e) => setDecide({ ...decide, [a.id]: { ...dd, note: e.target.value } })} />
                        <input className="input h-9" placeholder="Actual" value={dd.actual} onChange={(e) => setDecide({ ...decide, [a.id]: { ...dd, actual: e.target.value } })} />
                        <Button size="sm" variant="success" disabled={post.isPending || dd.note.length < 3} onClick={() => post.mutate({ path: `/kpis/appeals/${a.id}/decide`, body: { accept: true, note: dd.note, actual: dd.actual || undefined } })}>Accept</Button>
                        <Button size="sm" variant="ghost" disabled={post.isPending || dd.note.length < 3} onClick={() => post.mutate({ path: `/kpis/appeals/${a.id}/decide`, body: { accept: false, note: dd.note } })}>Reject</Button>
                      </div>
                    )}
                  </div>
                );
              })}
              {!c.appeals.length && <p>No appeals.</p>}
              {mayAppeal && (
                <div className="grid gap-2 border-t border-stroke pt-3 dark:border-stroke-dark">
                  <p className="font-medium text-dark dark:text-white">Appeal a KPI</p>
                  <select className="input" value={appeal.kpiCode} onChange={(e) => setAppeal({ ...appeal, kpiCode: e.target.value })}><option value="">Select KPI…</option>{c.lines.map((l) => <option key={l.kpiCode} value={l.kpiCode}>{l.definition?.name ?? l.kpiCode}</option>)}</select>
                  <textarea className="input min-h-[70px]" placeholder="What is wrong and why (at least 10 characters)" value={appeal.reason} onChange={(e) => setAppeal({ ...appeal, reason: e.target.value })} />
                  <input className="input" placeholder="Correct actual (optional)" inputMode="decimal" value={appeal.proposedActual} onChange={(e) => setAppeal({ ...appeal, proposedActual: e.target.value })} />
                  <Button disabled={post.isPending || !appeal.kpiCode || appeal.reason.length < 10} onClick={() => post.mutate({ path: `/kpis/scorecards/${id}/appeals`, body: { kpiCode: appeal.kpiCode, reason: appeal.reason, proposedActual: appeal.proposedActual || undefined } })}>Submit appeal</Button>
                </div>
              )}
            </CardBody>
          </Card>

          <Card className="col-span-12 xl:col-span-5">
            <CardHeader title="Review history" subtitle="From the tamper-evident audit trail" />
            <CardBody>
              <ol className="space-y-3 text-sm">
                {c.history.map((h, i) => (
                  <li key={i} className="flex gap-3">
                    <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-primary" />
                    <span><span className="font-medium text-dark dark:text-white">{h.action.replace('KPI_', '').replace(/_/g, ' ').toLowerCase()}</span> · {h.actor} · {new Date(h.occurredAt).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}</span>
                  </li>
                ))}
              </ol>
            </CardBody>
          </Card>
        </div>
      )}
    </>
  );
}
