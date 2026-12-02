'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Account, api, PettyFloatDetail } from '@/lib/api';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const FACES = ['1000', '500', '200', '100', '50', '20', '10', '5', '1'];
const today = () => new Date().toISOString().slice(0, 10);

/** One float: vouchers paid out by the custodian, approvals, replenishment and the cash count sheet. */
export default function FloatPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const qc = useQueryClient();
  const me = session.claims()?.sub;
  const [note, setNote] = useState('');
  const [v, setV] = useState({ voucherDate: today(), payee: '', description: '', accountId: '', amount: '' });
  const [count, setCount] = useState<Record<string, string>>({});
  const [witness, setWitness] = useState('');
  const [countNote, setCountNote] = useState('');
  const q = useQuery({ queryKey: ['petty-float', id], queryFn: () => api<PettyFloatDetail>(`/treasury/petty-cash/floats/${id}`) });
  const f = q.data;
  const accounts = useQuery({ queryKey: ['accounts', f?.companyId], enabled: !!f, queryFn: () => api<Account[]>(`/accounts?companyId=${f!.companyId}`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['petty-float', id] }); qc.invalidateQueries({ queryKey: ['petty-floats'] }); };
  const post = (path: string, body: unknown = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const act = useMutation({ mutationFn: ({ path, body }: { path: string; body?: unknown }) => post(path, body), onSuccess: () => { setNote(''); refresh(); } });
  const voucher = useMutation({ mutationFn: () => post(`/treasury/petty-cash/floats/${id}/vouchers`, v), onSuccess: () => { setV({ voucherDate: today(), payee: '', description: '', accountId: '', amount: '' }); refresh(); } });
  const counted = FACES.reduce((s, k) => s + Number(k) * (Number(count[k]) || 0), 0);
  const record = useMutation({
    mutationFn: () => post(`/treasury/petty-cash/floats/${id}/counts`, { denominations: Object.fromEntries(FACES.filter((k) => Number(count[k]) > 0).map((k) => [k, Number(count[k])])), witnessName: witness || undefined, note: countNote || undefined }),
    onSuccess: () => { setCount({}); setWitness(''); setCountNote(''); refresh(); },
  });
  const expenses = (accounts.data ?? []).filter((a) => a.type === 'EXPENSE' && a.isPostable && a.active && a.controlType === 'NONE');
  const err = q.error ?? act.error ?? voucher.error ?? record.error;
  const ccy = f?.currency ?? 'KES';
  const decision = (path: string, approve: boolean) => act.mutate({ path: `${path}/${approve ? 'approve' : 'reject'}`, body: note ? { note } : {} });

  return (
    <>
      <PageTitle title={f ? `${f.code} ${f.name}` : 'Petty cash float'} crumbs={[{ label: 'Treasury' }, { label: 'Petty cash', href: '/treasury/petty-cash' }, { label: f?.code ?? '…' }]} action={f ? <StatusBadge status={f.status} /> : null} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {f && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 xl:col-span-8">
            <Card>
              <CardHeader title="Vouchers" subtitle={`Up to ${formatAmount(f.limits.voucherMax, ccy)} each; above ${formatAmount(f.limits.approvalAbove, ccy)} another person approves`} />
              <CardBody className="pb-0"><input className="input" placeholder="Note (needed to reject)" value={note} onChange={(e) => setNote(e.target.value)} /></CardBody>
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Voucher</TH><TH>Paid to</TH><TH>Expense</TH><TH className="text-right">Amount</TH><TH>Status</TH><TH /></tr></THead>
                  <tbody>
                    {f.vouchers.map((x) => (
                      <TR key={x.id}>
                        <TD>{x.voucherNo}<div className="text-xs text-dark-5">{formatDate(x.voucherDate)}</div></TD>
                        <TD>{x.payee}<div className="max-w-xs truncate text-xs text-dark-5" title={x.description}>{x.description}</div></TD>
                        <TD className="text-sm">{x.account ? `${x.account.code} ${x.account.name}` : ''}</TD>
                        <TD className="text-right">{formatAmount(x.amount, ccy)}</TD>
                        <TD><StatusBadge status={x.status} />{x.approvedByName && <div className="text-xs text-dark-5">{x.approvedByName}</div>}</TD>
                        <TD className="space-x-1 whitespace-nowrap text-right">
                          {x.status === 'PENDING' && <>
                            <Button size="sm" variant="success" disabled={act.isPending} onClick={() => decision(`/treasury/petty-cash/vouchers/${x.id}`, true)}>Approve</Button>
                            <Button size="sm" variant="outline" disabled={act.isPending || note.length < 3} onClick={() => decision(`/treasury/petty-cash/vouchers/${x.id}`, false)}>Reject</Button>
                          </>}
                        </TD>
                      </TR>
                    ))}
                    {!f.vouchers.length && <EmptyRow cols={6}>No vouchers yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Replenishments" subtitle="Posts each voucher to its expense account and restores the float from the bank" action={f.status === 'ACTIVE' ? <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/treasury/petty-cash/floats/${id}/replenish` })}>Prepare replenishment</Button> : null} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Number</TH><TH>Prepared by</TH><TH className="text-right">Total</TH><TH>Status</TH><TH /></tr></THead>
                  <tbody>
                    {f.replenishments.map((r) => (
                      <TR key={r.id}>
                        <TD>{r.replenishmentNo}<div className="text-xs text-dark-5">{formatDate(r.createdAt)}</div></TD>
                        <TD>{r.createdByName}</TD>
                        <TD className="text-right">{formatAmount(r.total, ccy)}</TD>
                        <TD><StatusBadge status={r.status} />{r.journalId && <Link className="ml-2 text-xs text-primary" href={`/journals/${r.journalId}`}>Journal</Link>}</TD>
                        <TD className="space-x-1 whitespace-nowrap text-right">
                          {r.status === 'DRAFT' && <>
                            <Button size="sm" variant="success" disabled={act.isPending} onClick={() => decision(`/treasury/petty-cash/replenishments/${r.id}`, true)}>Approve and post</Button>
                            <Button size="sm" variant="outline" disabled={act.isPending || note.length < 3} onClick={() => decision(`/treasury/petty-cash/replenishments/${r.id}`, false)}>Reject</Button>
                          </>}
                        </TD>
                      </TR>
                    ))}
                    {!f.replenishments.length && <EmptyRow cols={5}>None yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card>
              <CardHeader title="Cash counts" subtitle="Recorded for the audit trail; a difference needs an explanation" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Counted</TH><TH>By</TH><TH className="text-right">Expected</TH><TH className="text-right">Counted</TH><TH className="text-right">Difference</TH></tr></THead>
                  <tbody>
                    {f.counts.map((c) => (
                      <TR key={c.id}>
                        <TD>{formatDate(c.countedAt)}{c.note && <div className="max-w-xs truncate text-xs text-dark-5" title={c.note}>{c.note}</div>}</TD>
                        <TD>{c.countedByName}{c.witnessName && <div className="text-xs text-dark-5">witness {c.witnessName}</div>}</TD>
                        <TD className="text-right">{formatAmount(c.expected, ccy)}</TD>
                        <TD className="text-right">{formatAmount(c.counted, ccy)}</TD>
                        <TD className={`text-right ${Number(c.difference) !== 0 ? 'text-red' : ''}`}>{formatAmount(c.difference, ccy)}</TD>
                      </TR>
                    ))}
                    {!f.counts.length && <EmptyRow cols={5}>Not counted yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
          <div className="col-span-12 space-y-6 xl:col-span-4">
            <Card>
              <CardHeader title="Position" />
              <CardBody>
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between"><dt>Imprest</dt><dd className="text-dark dark:text-white">{formatAmount(f.position.imprest, ccy)}</dd></div>
                  <div className="flex justify-between"><dt>Paid out, not replenished</dt><dd className="text-dark dark:text-white">{formatAmount(f.position.paidOut, ccy)}</dd></div>
                  <div className="flex justify-between"><dt>Should be in the box</dt><dd className="font-semibold text-dark dark:text-white">{formatAmount(f.position.inBox, ccy)}</dd></div>
                  <div className="flex justify-between"><dt>Waiting approval</dt><dd className="text-dark dark:text-white">{formatAmount(f.position.pending, ccy)}</dd></div>
                  <div className="flex justify-between border-t border-stroke pt-2 dark:border-stroke-dark"><dt>Custodian</dt><dd className="text-dark dark:text-white">{f.custodianName}</dd></div>
                  <div className="flex justify-between"><dt>Facility</dt><dd className="text-dark dark:text-white">{f.facility.code}</dd></div>
                  <div className="flex justify-between"><dt>Account</dt><dd className="text-dark dark:text-white">{f.account?.code}</dd></div>
                </dl>
                {f.status === 'DRAFT' && <div className="mt-4 flex gap-2">
                  <Button size="sm" variant="success" disabled={act.isPending} onClick={() => decision(`/treasury/petty-cash/floats/${id}`, true)}>Approve and fund</Button>
                  <Button size="sm" variant="outline" disabled={act.isPending || note.length < 3} onClick={() => decision(`/treasury/petty-cash/floats/${id}`, false)}>Reject</Button>
                </div>}
                {f.status === 'DRAFT' && <p className="mt-2 text-xs text-dark-5">Proposed by {f.createdByName}; a different person approves.</p>}
              </CardBody>
            </Card>
            {f.status === 'ACTIVE' && f.custodianId === me && (
              <Card>
                <CardHeader title="Pay out a voucher" subtitle="Only the custodian records vouchers" />
                <CardBody className="space-y-3 text-sm">
                  <label className="block">Date<input className="input mt-1" type="date" value={v.voucherDate} onChange={(e) => setV({ ...v, voucherDate: e.target.value })} /></label>
                  <label className="block">Paid to<input className="input mt-1" value={v.payee} onChange={(e) => setV({ ...v, payee: e.target.value })} /></label>
                  <label className="block">For<input className="input mt-1" value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} /></label>
                  <label className="block">Expense account<select className="input mt-1" value={v.accountId} onChange={(e) => setV({ ...v, accountId: e.target.value })}><option value="">Choose…</option>{expenses.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></label>
                  <label className="block">Amount<input className="input mt-1" inputMode="decimal" value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} /></label>
                  <Button disabled={voucher.isPending || !v.payee || !v.description || !v.accountId || !v.amount} onClick={() => voucher.mutate()}>Record voucher</Button>
                </CardBody>
              </Card>
            )}
            {f.status === 'ACTIVE' && (
              <Card>
                <CardHeader title="Count the cash" subtitle={`Should be ${formatAmount(f.position.inBox, ccy)}`} />
                <CardBody className="space-y-3 text-sm">
                  <div className="grid grid-cols-3 gap-2">
                    {FACES.map((k) => <label key={k} className="block text-xs">{k}<input className="input mt-1 h-9 py-1" type="number" min={0} value={count[k] ?? ''} onChange={(e) => setCount({ ...count, [k]: e.target.value })} /></label>)}
                  </div>
                  <p>Counted <strong>{formatAmount(counted.toFixed(2), ccy)}</strong>; difference {formatAmount((counted - Number(f.position.inBox)).toFixed(2), ccy)}</p>
                  <label className="block">Witness<input className="input mt-1" value={witness} onChange={(e) => setWitness(e.target.value)} /></label>
                  <label className="block">Explanation (if it differs)<input className="input mt-1" value={countNote} onChange={(e) => setCountNote(e.target.value)} /></label>
                  <Button disabled={record.isPending || counted <= 0} onClick={() => record.mutate()}>Record count</Button>
                </CardBody>
              </Card>
            )}
          </div>
        </div>
      )}
    </>
  );
}
