'use client';

import Link from 'next/link';
import { use, useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CreditAccountDetail, CREDIT_STATUS_LABEL, letterStep } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

/** One payer's credit account: status and exposure, contact for letters, limit reviews, letters sent and payment plans. */
export default function CreditAccountPage({ params }: { params: Promise<{ payerId: string }> }) {
  const { payerId } = use(params);
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['credit-account', payerId], queryFn: () => api<CreditAccountDetail>(`/credit/accounts/${payerId}`) });
  const [contact, setContact] = useState({ contactName: '', contactEmail: '', postalAddress: '' });
  const [review, setReview] = useState({ creditLimit: '', reviewDate: '', assessment: '' });
  useEffect(() => {
    const a = q.data?.account;
    if (a) setContact({ contactName: a.contactName ?? '', contactEmail: a.contactEmail ?? '', postalAddress: a.postalAddress ?? '' });
  }, [q.data?.account]);
  const refresh = () => { qc.invalidateQueries({ queryKey: ['credit-account', payerId] }); qc.invalidateQueries({ queryKey: ['credit-accounts'] }); qc.invalidateQueries({ queryKey: ['credit-reviews'] }); };
  const saveContact = useMutation({
    mutationFn: () => api(`/credit/accounts/${payerId}/contact`, { method: 'PATCH', body: JSON.stringify({ contactName: contact.contactName || undefined, contactEmail: contact.contactEmail || undefined, postalAddress: contact.postalAddress || undefined }) }),
    onSuccess: refresh,
  });
  const propose = useMutation({ mutationFn: () => api('/credit/reviews', { method: 'POST', body: JSON.stringify({ payerId, ...review }) }), onSuccess: () => { setReview({ creditLimit: '', reviewDate: '', assessment: '' }); refresh(); } });
  const err = q.error ?? saveContact.error ?? propose.error;
  const d = q.data;
  const a = d?.account;

  return (
    <>
      <PageTitle title={d ? `${d.payer.code} ${d.payer.name}` : 'Credit account'} crumbs={[{ label: 'Credit control' }, { label: 'Credit accounts', href: '/credit' }, { label: d?.payer.code ?? '…' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {a && d && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 xl:col-span-8">
            <Card>
              <CardHeader title="Status" subtitle={`Last checked ${a.evaluatedAt ? formatDate(a.evaluatedAt) : 'never'}. ${d.payer.creditTermsDays}-day terms.`} />
              <CardBody className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <div><div className="text-xs text-dark-5">Status</div><StatusBadge status={a.status} label={CREDIT_STATUS_LABEL[a.status]} /><div className="mt-1 text-xs text-dark-5">{a.statusReason}</div></div>
                <div><div className="text-xs text-dark-5">Credit limit</div><div className="font-semibold">{a.creditLimit ? formatAmount(a.creditLimit, a.currency) : 'No limit'}</div><div className="text-xs text-dark-5">Review {a.reviewDate ? formatDate(a.reviewDate) : 'not set'}</div></div>
                <div><div className="text-xs text-dark-5">Exposure</div><div className="font-semibold">{formatAmount(a.exposure, a.currency)}</div><div className="text-xs text-dark-5">{a.utilisationPct ? `${a.utilisationPct}% of limit` : ''}{Number(a.unbilledWip) ? ` · incl. ${formatAmount(a.unbilledWip, a.currency)} unbilled` : ''}</div></div>
                <div><div className="text-xs text-dark-5">Oldest overdue</div><div className="font-semibold">{a.oldestDaysPastDue} days</div></div>
              </CardBody>
              {a.assessment && <CardBody className="pt-0 text-sm"><span className="text-dark-5">Assessment: </span>{a.assessment}</CardBody>}
            </Card>
            <Card>
              <CardHeader title="Credit limit reviews" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH className="text-right">Limit</TH><TH>Next review</TH><TH>Assessment</TH><TH>Proposed</TH><TH>Decision</TH><TH>Status</TH></tr></THead>
                  <tbody>
                    {d.reviews.map((r) => (
                      <TR key={r.id}>
                        <TD className="text-right">{formatAmount(r.creditLimit)}</TD>
                        <TD>{formatDate(r.reviewDate)}</TD>
                        <TD className="max-w-[240px] truncate" title={r.assessment}>{r.assessment}</TD>
                        <TD>{r.proposedByName}<div className="text-xs text-dark-5">{formatDate(r.proposedAt)}</div></TD>
                        <TD>{r.decidedByName ?? '—'}{r.decisionNote && <div className="text-xs text-dark-5">{r.decisionNote}</div>}</TD>
                        <TD><StatusBadge status={r.status} /></TD>
                      </TR>
                    ))}
                    {!d.reviews.length && <EmptyRow cols={6}>No limit has been proposed yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Letters" action={<Link className="text-sm text-primary" href="/credit/letters">All letters</Link>} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Letter</TH><TH>Step</TH><TH className="text-right">Overdue</TH><TH>Channel</TH><TH>Status</TH><TH>Date</TH></tr></THead>
                  <tbody>
                    {d.letters.map((l) => (
                      <TR key={l.id}>
                        <TD><Link className="text-primary" href={`/credit/letters?open=${l.id}`}>{l.letterNo}</Link></TD>
                        <TD>{letterStep(l.ruleCode)}</TD>
                        <TD className="text-right">{formatAmount(l.totalOverdue, l.currency)}</TD>
                        <TD><StatusBadge status={l.channel} label={l.channel === 'EMAIL' ? `Email ${l.toEmail ?? ''}` : 'Print'} /></TD>
                        <TD><StatusBadge status={l.status} />{l.lastError && <div className="text-xs text-red">{l.lastError}</div>}</TD>
                        <TD>{formatDate(l.sentAt ?? l.printedAt ?? l.createdAt)}</TD>
                      </TR>
                    ))}
                    {!d.letters.length && <EmptyRow cols={6}>No letters yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Payment plans" action={<Link className="text-sm text-primary" href={`/credit/plans?payerId=${payerId}`}>Propose a plan</Link>} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Plan</TH><TH className="text-right">Total</TH><TH className="text-right">Collected</TH><TH>Instalments</TH><TH>Status</TH></tr></THead>
                  <tbody>
                    {d.plans.map((p) => (
                      <TR key={p.id}><TD>{p.planNo}</TD><TD className="text-right">{formatAmount(p.total, p.currency)}</TD><TD className="text-right">{formatAmount(p.collected, p.currency)}</TD><TD>{p.instalments.length}, last {formatDate(p.instalments[p.instalments.length - 1]?.dueDate)}</TD><TD><StatusBadge status={p.status} /></TD></TR>
                    ))}
                    {!d.plans.length && <EmptyRow cols={5}>No payment plans.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
          <div className="col-span-12 space-y-6 xl:col-span-4">
            <Card>
              <CardHeader title="Propose a credit limit" subtitle="Another person with approval rights must approve it" />
              <CardBody className="space-y-3">
                <input className="input" placeholder="Credit limit" inputMode="decimal" value={review.creditLimit} onChange={(e) => setReview({ ...review, creditLimit: e.target.value })} />
                <label className="block text-sm text-dark-5">Next review date<input type="date" className="input mt-1" value={review.reviewDate} onChange={(e) => setReview({ ...review, reviewDate: e.target.value })} /></label>
                <textarea className="input min-h-[100px]" placeholder="Assessment: payment history, financial standing, contract terms" value={review.assessment} onChange={(e) => setReview({ ...review, assessment: e.target.value })} />
                <Button disabled={propose.isPending || !review.creditLimit || !review.reviewDate || review.assessment.length < 10} onClick={() => propose.mutate()}>Propose</Button>
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Contact for letters" subtitle="Letters are emailed when an address is set, otherwise printed" />
              <CardBody className="space-y-3">
                <input className="input" placeholder="Contact name" value={contact.contactName} onChange={(e) => setContact({ ...contact, contactName: e.target.value })} />
                <input className="input" type="email" placeholder="Email" value={contact.contactEmail} onChange={(e) => setContact({ ...contact, contactEmail: e.target.value })} />
                <textarea className="input min-h-[80px]" placeholder="Postal address" value={contact.postalAddress} onChange={(e) => setContact({ ...contact, postalAddress: e.target.value })} />
                <Button variant="outline" disabled={saveContact.isPending} onClick={() => saveContact.mutate()}>{saveContact.isSuccess ? 'Saved' : 'Save contact'}</Button>
              </CardBody>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
