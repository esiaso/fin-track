'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, AR_BUCKETS, debtorLabel, PromiseRow, WorklistRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const TYPES = ['CALL', 'EMAIL', 'SMS', 'LETTER', 'VISIT', 'STATEMENT_SENT', 'ESCALATION'];
const keyOf = (r: WorklistRow) => (r.party === 'PAYER' ? `P|${r.payer?.id}` : `T|${r.patientRef}`);

export default function CollectionsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [asOf, setAsOf] = useState(() => new Date().toISOString().slice(0, 10));
  const [sel, setSel] = useState<WorklistRow | null>(null);
  const [act, setAct] = useState({ type: 'CALL', note: '', nextActionDate: '' });
  const [promise, setPromise] = useState({ amount: '', promisedDate: '' });
  const wl = useQuery({ queryKey: ['ar-worklist', companyId, asOf], enabled: !!companyId, queryFn: () => api<WorklistRow[]>(`/ar/collections/worklist?companyId=${companyId}&asOf=${asOf}`) });
  const promises = useQuery({ queryKey: ['ar-promises', companyId, asOf], enabled: !!companyId, queryFn: () => api<PromiseRow[]>(`/ar/promises?companyId=${companyId}&asOf=${asOf}`) });
  const debtor = sel ? { companyId, party: sel.party, ...(sel.party === 'PAYER' ? { payerId: sel.payer?.id } : { patientRef: sel.patientRef }) } : null;
  const refresh = () => { qc.invalidateQueries({ queryKey: ['ar-worklist'] }); qc.invalidateQueries({ queryKey: ['ar-promises'] }); };
  const log = useMutation({ mutationFn: () => api('/ar/collections/activities', { method: 'POST', body: JSON.stringify({ ...debtor, type: act.type, note: act.note, ...(act.nextActionDate ? { nextActionDate: act.nextActionDate } : {}) }) }), onSuccess: () => { setAct({ type: 'CALL', note: '', nextActionDate: '' }); refresh(); } });
  const ptp = useMutation({ mutationFn: () => api('/ar/promises', { method: 'POST', body: JSON.stringify({ ...debtor, ...promise }) }), onSuccess: () => { setPromise({ amount: '', promisedDate: '' }); refresh(); } });
  const err = wl.error ?? promises.error ?? log.error ?? ptp.error;

  return (
    <>
      <PageTitle title="Collections" crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Collections' }]} action={<input type="date" className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As of" />} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Worklist" subtitle="Overdue debtors, largest first. Disputed balances are shown but not chased." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Debtor</TH><TH className="text-right">Overdue (KES)</TH><TH className="text-right">Disputed</TH><TH>Oldest</TH><TH>Promise</TH><TH>Last contact</TH></tr></THead>
              <tbody>
                {wl.data?.map((r) => (
                  <TR key={keyOf(r)} className={`cursor-pointer ${sel && keyOf(sel) === keyOf(r) ? 'bg-primary/[0.06]' : 'hover:bg-gray-1 dark:hover:bg-white/[0.03]'}`} onClick={() => setSel(r)}>
                    <TD><span className="font-medium">{debtorLabel(r)}</span><span className="block text-xs text-dark-5">{r.debtorType.replace(/_/g, ' ').toLowerCase()}</span></TD>
                    <TD className="text-right font-semibold">{formatAmount(r.overdue, '')}</TD>
                    <TD className="text-right">{Number(r.disputed) ? <span className="text-red">{formatAmount(r.disputed, '')}</span> : '—'}</TD>
                    <TD>{AR_BUCKETS.find(([k]) => k === r.bucket)?.[1]} days</TD>
                    <TD>{r.promise ? <span>{formatAmount(r.promise.amount, '')}<span className="block text-xs text-dark-5">by {formatDate(r.promise.promisedDate)}</span></span> : '—'}</TD>
                    <TD>{r.lastActivity ? <span className="capitalize">{r.lastActivity.type.replace('_', ' ').toLowerCase()}<span className="block text-xs normal-case text-dark-5">{formatDate(r.lastActivity.at)}{r.lastActivity.nextActionDate ? ` · next ${formatDate(r.lastActivity.nextActionDate)}` : ''}</span></span> : <span className="text-amber">Never contacted</span>}</TD>
                  </TR>
                ))}
                {!wl.isLoading && !wl.data?.length && <EmptyRow cols={6}>Nothing overdue.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="col-span-12 space-y-6 2xl:col-span-4">
          <Card>
            <CardHeader title={sel ? debtorLabel(sel) : 'Select a debtor'} subtitle={sel ? `${formatAmount(sel.open)} open · ${formatAmount(sel.overdue)} overdue` : 'Pick a row to log contact or record a promise'} />
            {sel && (
              <CardBody className="space-y-5">
                <div className="space-y-2">
                  <p className="text-sm font-medium text-dark dark:text-white">Log contact</p>
                  <div className="grid grid-cols-2 gap-2">
                    <select className="input" value={act.type} onChange={(e) => setAct({ ...act, type: e.target.value })} aria-label="Contact type">{TYPES.map((t) => <option key={t} value={t}>{t.replace('_', ' ').toLowerCase()}</option>)}</select>
                    <input type="date" className="input" value={act.nextActionDate} onChange={(e) => setAct({ ...act, nextActionDate: e.target.value })} aria-label="Next action date" />
                  </div>
                  <textarea className="input min-h-[80px]" placeholder="What was agreed" value={act.note} onChange={(e) => setAct({ ...act, note: e.target.value })} />
                  <Button className="w-full" variant="outline" disabled={act.note.length < 3 || log.isPending} onClick={() => log.mutate()}>Save contact</Button>
                </div>
                <div className="space-y-2 border-t border-stroke pt-4 dark:border-stroke-dark">
                  <p className="text-sm font-medium text-dark dark:text-white">Promise to pay</p>
                  <div className="grid grid-cols-2 gap-2">
                    <input className="input" placeholder="Amount" value={promise.amount} onChange={(e) => setPromise({ ...promise, amount: e.target.value })} />
                    <input type="date" className="input" value={promise.promisedDate} onChange={(e) => setPromise({ ...promise, promisedDate: e.target.value })} aria-label="Promised date" />
                  </div>
                  <Button className="w-full" disabled={!promise.amount || !promise.promisedDate || ptp.isPending} onClick={() => ptp.mutate()}>Record promise</Button>
                </div>
              </CardBody>
            )}
          </Card>
          <Card>
            <CardHeader title="Promises" subtitle="Kept when allocated cash reaches the amount; broken when the date passes" />
            <CardBody className="space-y-3 text-sm">
              {promises.data?.slice(0, 12).map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3">
                  <div className="min-w-0"><p className="truncate font-medium text-dark dark:text-white">{debtorLabel(p)}</p><p className="text-xs">{formatAmount(p.amount, p.currency ?? 'KES')} by {formatDate(p.promisedDate)} · collected {formatAmount(p.collected, '')}</p></div>
                  <StatusBadge status={p.status} />
                </div>
              ))}
              {!promises.data?.length && <p>No promises recorded.</p>}
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
