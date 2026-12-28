'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { DOMAIN_LABEL, FINDING_CATEGORY_LABEL, FINDING_OUTCOMES, needsReview, OUTCOME_LABEL } from '@fintrack/shared';
import { api, FindingDetail } from '@/lib/api';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { confidence, evidenceValue, monthName, recordOf, RISK_LABEL, SOURCE_PAGE, STATUS_LABEL, statusTone } from '@/components/intelligence/shared';
import { formatAmount, formatDate } from '@/lib/utils';

const EVENT: Record<string, string> = { RAISED: 'Raised', ASSIGNED: 'Assigned', STARTED: 'Investigation started', CONCLUDED: 'Conclusion recorded', ACCEPTED: 'Conclusion accepted', RETURNED: 'Sent back', COMMENT: 'Comment', JOURNAL_DRAFTED: 'Draft journal created', REFRESHED: 'Brought up to date', NO_LONGER_DETECTED: 'No longer seen' };
const link = 'font-medium text-primary hover:underline dark:text-primary-light';
const muted = 'text-dark-5 dark:text-dark-6';

export default function FindingPage() {
  const { id } = useParams<{ id: string }>();
  const q = useQuery({ queryKey: ['finding', id], queryFn: () => api<FindingDetail>(`/intelligence/findings/${id}`) });
  const f = q.data;
  const facts: [string, React.ReactNode][] = f ? [
    ['Category', FINDING_CATEGORY_LABEL[f.category]], ['Area', DOMAIN_LABEL[f.domain]], ['Financial period', monthName(f.period)],
    ['Department or cost centre', f.costCentre ?? f.department ?? 'None recorded'], ['Facility', f.facility ?? 'Whole company'], ['Account', f.account ?? 'More than one, or none'],
    ...(f.party ? [[f.domain === 'AP' ? 'Supplier' : 'Payer', f.party] as [string, string]] : []),
    ['Financial exposure', formatAmount(f.exposure, f.currency)], ['Confidence', confidence(f.confidence)], ['Officer', f.assignedTo?.name ?? 'Not assigned'],
  ] : [];
  const page = f?.sourcePath ? SOURCE_PAGE.find(([re]) => re.test(f.sourcePath!))?.[1] ?? 'Open the figures' : null;
  return (
    <>
      <PageTitle title={f ? f.findingNo : 'Finding'} crumbs={[{ label: 'Finance intelligence', href: '/intelligence' }, { label: 'Findings', href: '/intelligence/findings' }, { label: f?.findingNo ?? '…' }]} />
      {q.error ? <ErrorNotice error={q.error} /> : null}
      {f && (
        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-3 2xl:gap-7">
          <div className="space-y-4 xl:col-span-2 2xl:space-y-7">
            <Card>
              <CardHeader title={f.title} action={<div className="flex gap-2"><StatusBadge status={f.risk} label={`${RISK_LABEL[f.risk]} risk`} /><StatusBadge status={statusTone(f.status)} label={STATUS_LABEL[f.status]} /></div>} />
              <CardBody className="space-y-5 text-sm text-dark dark:text-white">
                {!f.stillDetected && <p className="rounded-lg bg-blue-soft p-3 text-blue">The latest analysis no longer sees this. The records behind it may have been corrected; say so when you close it.</p>}
                <p className="whitespace-pre-line leading-relaxed">{f.explanation}</p>
                <div><h3 className="mb-1 font-semibold">Recommended action</h3><p className="leading-relaxed">{f.recommendation}</p></div>
                <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">{facts.map(([k, v]) => <div key={k}><dt className={`text-xs ${muted}`}>{k}</dt><dd className="mt-0.5 font-medium">{v}</dd></div>)}</dl>
                <p className={`text-xs ${muted}`}>{f.explanationSource === 'LLM' ? `Explanation worded by ${f.explanationModel}. Every figure in it was calculated by FinTrack and checked against the evidence below.` : 'Standard wording. Every figure was calculated by FinTrack.'}</p>
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Evidence" />
              <CardBody><dl className="divide-y divide-stroke text-sm dark:divide-stroke-dark">{f.evidence.map((e, i) => <div key={i} className="flex flex-wrap justify-between gap-x-6 gap-y-1 py-2.5"><dt className={muted}>{e.label}</dt><dd className="font-medium text-dark dark:text-white">{evidenceValue(e, f.currency)}</dd></div>)}</dl></CardBody>
            </Card>
            <Card>
              <CardHeader title="Source transactions" subtitle={f.transactionCount > f.transactions.length ? `The first ${f.transactions.length} of ${f.transactionCount}` : undefined} action={f.sourcePath && page ? <Link className={`text-sm ${link}`} href={f.sourcePath}>{page}</Link> : undefined} />
              {f.transactions.length ? (
                <div className="mt-4">
                  <Table>
                    <THead><tr><TH>Record</TH><TH>Kind</TH><TH>Date</TH><TH className="text-right">Amount</TH><TH>Why it is here</TH></tr></THead>
                    <tbody>
                      {f.transactions.map((t) => {
                        const r = recordOf(t.entityType);
                        const path = r.path(t.entityId);
                        return <TR key={t.id}><TD>{path ? <Link className={link} href={path}>{t.reference}</Link> : t.reference}</TD><TD>{r.label}</TD><TD>{formatDate(t.date)}</TD><TD className="text-right">{formatAmount(t.amount, f.currency)}</TD><TD>{t.role === 'SUSPECT' ? 'To check' : 'For comparison'}</TD></TR>;
                      })}
                    </tbody>
                  </Table>
                </div>
              ) : <CardBody className={`text-sm ${muted}`}>This finding is about a balance or a trend rather than single records.</CardBody>}
            </Card>
          </div>
          <div className="space-y-4 2xl:space-y-7">
            <Steps f={f} />
            {f.proposal && <Proposal f={f} />}
            <Card>
              <CardHeader title="History" />
              <CardBody><ol className="space-y-4 text-sm">{f.events.map((e) => <li key={e.id} className="border-l-2 border-stroke pl-3 dark:border-stroke-dark"><p className="font-medium text-dark dark:text-white">{EVENT[e.action] ?? e.action}</p><p className={`text-xs ${muted}`}>{e.by}, {new Date(e.at).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}</p>{e.note && <p className="mt-1 whitespace-pre-line text-dark dark:text-white">{e.note}</p>}</li>)}</ol></CardBody>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}

function useStep(f: FindingDetail) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ step, body = {} }: { step: string; body?: object }) => api<FindingDetail>(`/intelligence/findings/${f.id}/${step}`, { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: (next) => { qc.setQueryData(['finding', f.id], next); ['findings', 'intelligence'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); },
  });
}

/** Only what this person may do now is offered; the API decides again on every step. */
function Steps({ f }: { f: FindingDetail }) {
  const act = useStep(f);
  const a = f.actions;
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState('');
  const [officer, setOfficer] = useState('');
  const people = useQuery({ queryKey: ['finding-candidates', f.id], enabled: a.assign, queryFn: () => api<{ id: string; name: string }[]>(`/intelligence/findings/${f.id}/candidates`) });
  const go = (step: string, body?: object) => act.mutate({ step, body }, { onSuccess: () => { setNote(''); setOutcome(''); setOfficer(''); } });
  const short = note.trim().length < 3;
  const text = a.conclude ? 'What you found and what was done about it' : a.review ? 'Your review note' : 'Comment';
  return (
    <Card>
      <CardHeader title="Investigation" />
      <CardBody className="space-y-4 text-sm text-dark dark:text-white">
        {act.error ? <ErrorNotice error={act.error} /> : null}
        {f.outcome && <div className="rounded-lg bg-gray-2 p-3 dark:bg-white/5"><p className="font-medium">{OUTCOME_LABEL[f.outcome]}</p><p className="mt-1 whitespace-pre-line">{f.resolution}</p><p className={`mt-1 text-xs ${muted}`}>{f.concludedBy}{f.reviewedBy ? `, accepted by ${f.reviewedBy}` : ''}</p></div>}
        {a.involved && f.status !== 'CLOSED' && <p className="rounded-lg bg-amber-soft p-3 text-amber">You prepared or approved records in this finding, so someone else must investigate and review it.</p>}
        {f.status === 'AWAITING_REVIEW' && !a.review && !a.involved && <p className={muted}>Waiting for a second person to accept the conclusion.</p>}
        {a.take && <Button className="w-full" disabled={act.isPending} onClick={() => { const me = session.claims()?.sub; if (me) go('assign', { userId: me }); }}>Take this finding</Button>}
        {a.start && <Button className="w-full" disabled={act.isPending} onClick={() => go('start')}>Start investigating</Button>}
        {a.assign && (
          <div>
            <label className="label" htmlFor="officer">{f.assignedTo ? 'Move to another officer' : 'Assign to'}</label>
            <div className="flex gap-2"><select id="officer" className="input" value={officer} onChange={(e) => setOfficer(e.target.value)}><option value="">Choose a person</option>{people.data?.filter((u) => u.id !== f.assignedTo?.id).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select><Button variant="outline" disabled={!officer || act.isPending} onClick={() => go('assign', { userId: officer })}>Assign</Button></div>
          </div>
        )}
        {a.conclude && (
          <div>
            <label className="label" htmlFor="outcome">Outcome</label>
            <select id="outcome" className="input" value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="">Choose one</option>{FINDING_OUTCOMES.map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>)}</select>
          </div>
        )}
        {(a.conclude || a.review || a.comment) && (
          <div>
            <label className="label" htmlFor="note">{text}</label>
            <textarea id="note" className="input h-24 py-2" maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
            <div className="mt-3 flex flex-wrap gap-2">
              {a.conclude && <Button disabled={!outcome || note.trim().length < 10 || act.isPending} onClick={() => go('conclude', { outcome, resolution: note.trim() })}>{needsReview(f.risk) ? 'Send for review' : 'Close finding'}</Button>}
              {a.review && <Button disabled={short || act.isPending} onClick={() => go('accept', { note: note.trim() })}>Accept and close</Button>}
              {a.review && <Button variant="outline" disabled={short || act.isPending} onClick={() => go('return', { note: note.trim() })}>Send back</Button>}
              {a.comment && <Button variant="outline" disabled={short || act.isPending} onClick={() => go('comments', { note: note.trim() })}>Add comment</Button>}
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function Proposal({ f }: { f: FindingDetail }) {
  const act = useStep(f);
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  return (
    <Card>
      <CardHeader title="Proposed correction" subtitle="A draft for people to check. Nothing is posted from here." />
      <CardBody className="space-y-4 text-sm text-dark dark:text-white">
        {act.error ? <ErrorNotice error={act.error} /> : null}
        <p>{f.proposal!.description}</p>
        <ul className="space-y-2">{f.proposal!.lines.map((l, i) => <li key={i} className="flex justify-between gap-3"><span>{l.account}</span><span className="whitespace-nowrap font-medium">{Number(l.debit) ? `Dr ${formatAmount(l.debit, l.currency)}` : `Cr ${formatAmount(l.credit, l.currency)}`}</span></li>)}</ul>
        {f.draftJournal && <p><Link className={link} href={`/journals/${f.draftJournal.id}`}>{f.draftJournal.journalNo ?? 'Open the journal'}</Link> <StatusBadge status={f.draftJournal.status} /></p>}
        {f.actions.draftJournal && (
          <div>
            <label className="label" htmlFor="journal-date">Journal date</label>
            <div className="flex gap-2"><input id="journal-date" type="date" className="input" value={date} onChange={(e) => setDate(e.target.value)} /><Button variant="outline" className="shrink-0" disabled={!date || act.isPending} onClick={() => act.mutate({ step: 'draft-journal', body: { journalDate: date } })}>Create draft</Button></div>
            <p className={`mt-2 text-xs ${muted}`}>The draft goes through the usual approval, and someone else posts it.</p>
          </div>
        )}
      </CardBody>
    </Card>
  );
}
