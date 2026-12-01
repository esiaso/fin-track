'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, AssetDetail, Company } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const SOURCE: Record<string, string> = { AP_INVOICE: 'Supplier invoice', RECLASS: 'Work in progress', OPENING: 'Opening balance' };
const BANKS = ['BANK:DEFAULT', 'BANK:CASH', 'BANK:MPESA', 'BANK:CARD'];

export default function AssetPage() {
  const { id } = useParams<{ id: string }>();
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const a = useQuery({ queryKey: ['asset', id], queryFn: () => api<AssetDetail>(`/assets/${id}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const [t, setT] = useState({ toFacilityId: '', transferDate: '', reason: '' });
  const [x, setX] = useState({ disposalDate: '', proceeds: '', bankMappingKey: 'BANK:DEFAULT', reason: '' });
  const refresh = () => ['asset', 'assets', 'asset-disposals', 'close-checklist'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const act = useMutation({ mutationFn: (m: { path: string; body?: unknown }) => api(m.path, { method: 'POST', body: JSON.stringify(m.body ?? {}) }), onSuccess: () => { setT({ toFacilityId: '', transferDate: '', reason: '' }); setX({ disposalDate: '', proceeds: '', bankMappingKey: 'BANK:DEFAULT', reason: '' }); refresh(); } });
  const d = a.data;
  const inUse = d && (d.status === 'ACTIVE' || d.status === 'FULLY_DEPRECIATED');
  const pending = d?.disposals.find((v) => v.status === 'DRAFT');
  const reject = (path: string) => { const reason = window.prompt('Reason'); if (reason) act.mutate({ path, body: { reason } }); };

  return (
    <>
      <PageTitle title={d ? `${d.assetNo} · ${d.description}` : 'Asset'} crumbs={[{ label: 'Fixed assets' }, { label: 'Asset register', href: '/assets' }, { label: d?.assetNo ?? '' }]} />
      {a.error || act.error ? <div className="mb-4"><ErrorNotice error={a.error ?? act.error} /></div> : null}
      {d ? (
        <>
          <div className="grid grid-cols-12 gap-4 2xl:gap-7">
            <Card className="col-span-12 xl:col-span-7">
              <CardHeader title="Asset" action={<StatusBadge status={d.status} />} />
              <CardBody>
                <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm md:grid-cols-3">
                  <Item k="Category" v={d.category?.name} />
                  <Item k="Facility" v={`${d.facility?.code ?? ''} · ${d.facility?.name ?? ''}`} />
                  <Item k="Tag / serial" v={[d.tagNo, d.serialNo].filter(Boolean).join(' / ') || '—'} />
                  <Item k="Comes from" v={`${SOURCE[d.source]}${d.invoice ? ` ${d.invoice.invoiceNumber} line ${d.apInvoiceLineNo}` : ''} (${d.sourceAccount?.code ?? ''})`} />
                  <Item k="In service from" v={formatDate(d.inServiceDate)} />
                  <Item k="Capitalised" v={`${formatDate(d.postingDate)}${d.journalNo ? ` · ${d.journalNo}` : ' · already on the cost account'}`} />
                  <Item k="Method" v={`${d.method === 'STRAIGHT_LINE' ? 'Straight line' : `Reducing balance ${Number(d.annualRate) * 100}% a year`}, ${d.usefulLifeMonths} months`} />
                  <Item k="Cost" v={formatAmount(d.cost)} />
                  <Item k="Residual value" v={formatAmount(d.residualValue)} />
                  <Item k="Depreciated" v={`${formatAmount(d.accumulatedDepreciation)}${d.depreciatedTo ? ` to ${formatDate(d.depreciatedTo)}` : ''}`} />
                  <Item k="Net book value" v={formatAmount(d.netBookValue)} />
                  {d.disposedOn ? <Item k="Disposed" v={formatDate(d.disposedOn)} /> : null}
                </dl>
                {d.status === 'DRAFT' ? (
                  <div className="mt-4 flex gap-2">
                    <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/assets/${d.id}/approve` })}>Approve</Button>
                    <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => reject(`/assets/${d.id}/reject`)}>Reject</Button>
                  </div>
                ) : null}
              </CardBody>
            </Card>

            <Card className="col-span-12 xl:col-span-5">
              <CardHeader title="Transfer or dispose" subtitle="A transfer moves cost and depreciation to the other facility in the ledger (asset:approve). A disposal is asked for by one person and approved by another." />
              <CardBody className="space-y-5">
                {inUse ? (
                  <>
                    <form className="grid grid-cols-2 gap-3" onSubmit={(e) => { e.preventDefault(); act.mutate({ path: `/assets/${d.id}/transfer`, body: t }); }}>
                      <div>
                        <label className="label" htmlFor="t-to">Move to</label>
                        <select id="t-to" className="input" value={t.toFacilityId} onChange={(e) => setT({ ...t, toFacilityId: e.target.value })}>
                          <option value="">Choose</option>
                          {facilities.filter((f) => f.id !== d.facilityId).map((f) => <option key={f.id} value={f.id}>{f.code} · {f.name}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="label" htmlFor="t-date">On</label>
                        <input id="t-date" type="date" className="input" value={t.transferDate} onChange={(e) => setT({ ...t, transferDate: e.target.value })} />
                      </div>
                      <div className="col-span-2">
                        <label className="label" htmlFor="t-reason">Reason</label>
                        <input id="t-reason" className="input" value={t.reason} onChange={(e) => setT({ ...t, reason: e.target.value })} />
                      </div>
                      <div><Button size="sm" type="submit" disabled={act.isPending || !t.toFacilityId || !t.transferDate || t.reason.trim().length < 3}>Transfer</Button></div>
                    </form>
                    {pending ? (
                      <div className="rounded-[7px] bg-amber-soft px-4 py-3 text-sm text-dark dark:text-white">
                        {pending.disposalNo} on {formatDate(pending.disposalDate)} for {formatAmount(pending.proceeds)} is waiting for approval: {pending.reason}
                        <div className="mt-2 flex gap-2">
                          <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/assets/disposals/${pending.id}/approve` })}>Approve & post</Button>
                          <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => reject(`/assets/disposals/${pending.id}/reject`)}>Reject</Button>
                        </div>
                      </div>
                    ) : (
                      <form className="grid grid-cols-2 gap-3" onSubmit={(e) => { e.preventDefault(); act.mutate({ path: `/assets/${d.id}/disposals`, body: { ...x, proceeds: x.proceeds || undefined, bankMappingKey: Number(x.proceeds) > 0 ? x.bankMappingKey : undefined } }); }}>
                        <div>
                          <label className="label" htmlFor="x-date">Disposal date</label>
                          <input id="x-date" type="date" className="input" value={x.disposalDate} onChange={(e) => setX({ ...x, disposalDate: e.target.value })} />
                        </div>
                        <div>
                          <label className="label" htmlFor="x-proceeds">Proceeds</label>
                          <input id="x-proceeds" className="input" inputMode="decimal" value={x.proceeds} onChange={(e) => setX({ ...x, proceeds: e.target.value })} placeholder="0 for scrapping" />
                        </div>
                        {Number(x.proceeds) > 0 ? (
                          <div>
                            <label className="label" htmlFor="x-bank">Received into</label>
                            <select id="x-bank" className="input" value={x.bankMappingKey} onChange={(e) => setX({ ...x, bankMappingKey: e.target.value })}>
                              {BANKS.map((b) => <option key={b} value={b}>{b.replace('BANK:', '').toLowerCase()}</option>)}
                            </select>
                          </div>
                        ) : null}
                        <div className="col-span-2">
                          <label className="label" htmlFor="x-reason">Reason</label>
                          <input id="x-reason" className="input" value={x.reason} onChange={(e) => setX({ ...x, reason: e.target.value })} />
                        </div>
                        <div><Button size="sm" variant="outline" type="submit" disabled={act.isPending || !x.disposalDate || x.reason.trim().length < 3}>Ask to dispose</Button></div>
                      </form>
                    )}
                  </>
                ) : (
                  <p className="text-sm text-dark-5">Only an asset in use can be transferred or disposed of.</p>
                )}
              </CardBody>
            </Card>
          </div>

          <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
            <Card className="col-span-12 xl:col-span-6">
              <CardHeader title="Depreciation posted" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Run</TH><TH>From</TH><TH>To</TH><TH>Facility</TH><TH className="text-right">Amount</TH></tr></THead>
                  <tbody>
                    {d.depreciation.map((l) => (
                      <TR key={l.id}>
                        <TD className="font-medium text-dark dark:text-white"><Link className="hover:text-primary" href={`/assets/depreciation?run=${l.runId}`}>{l.runNo}</Link></TD>
                        <TD>{formatDate(l.fromDate)}</TD>
                        <TD>{formatDate(l.toDate)}</TD>
                        <TD>{l.facility}</TD>
                        <TD className="text-right tabular-nums">{formatAmount(l.amount, '')}</TD>
                      </TR>
                    ))}
                    {!d.depreciation.length && <EmptyRow cols={5}>Nothing posted yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card className="col-span-12 xl:col-span-6">
              <CardHeader title="Rest of the useful life" subtitle="What future runs will charge if nothing changes" />
              <div className="mt-4 max-h-[420px] overflow-y-auto">
                <Table>
                  <THead><tr><TH>Month</TH><TH className="text-right">Charge</TH><TH className="text-right">Depreciated after</TH></tr></THead>
                  <tbody>
                    {d.schedule.map((m) => (
                      <TR key={m.month}><TD>{m.month}</TD><TD className="text-right tabular-nums">{formatAmount(m.amount, '')}</TD><TD className="text-right tabular-nums">{formatAmount(m.accumulatedAfter, '')}</TD></TR>
                    ))}
                    {!d.schedule.length && <EmptyRow cols={3}>Nothing left to depreciate.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>

          {d.transfers.length || d.disposals.length ? (
            <Card className="mt-4 2xl:mt-7">
              <CardHeader title="Transfers and disposals" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>What</TH><TH>Date</TH><TH>Detail</TH><TH className="text-right">Amount</TH><TH>Journal</TH></tr></THead>
                  <tbody>
                    {d.transfers.map((x2) => (
                      <TR key={x2.id}><TD>Transfer</TD><TD>{formatDate(x2.transferDate)}</TD><TD>{x2.from?.code} to {x2.to?.code}: {x2.reason}</TD><TD className="text-right tabular-nums">{formatAmount(x2.cost, '')}</TD><TD><Link className="text-primary" href={`/journals/${x2.journalId}`}>{x2.journalNo}</Link></TD></TR>
                    ))}
                    {d.disposals.map((x2) => (
                      <TR key={x2.id}><TD>{x2.disposalNo} <StatusBadge status={x2.status} /></TD><TD>{formatDate(x2.disposalDate)}</TD><TD className="max-w-[320px] whitespace-normal">{x2.reason}{x2.gainLoss ? ` · ${Number(x2.gainLoss) >= 0 ? 'gain' : 'loss'} ${formatAmount(Math.abs(Number(x2.gainLoss)), '')}` : ''}{x2.rejectReason ? ` · ${x2.rejectReason}` : ''}</TD><TD className="text-right tabular-nums">{formatAmount(x2.proceeds, '')}</TD><TD>{x2.journalId ? <Link className="text-primary" href={`/journals/${x2.journalId}`}>{x2.journalNo}</Link> : '—'}</TD></TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            </Card>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function Item({ k, v }: { k: string; v?: string | null }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-dark-5 dark:text-dark-6">{k}</dt>
      <dd className="mt-0.5 font-medium text-dark dark:text-white">{v ?? '—'}</dd>
    </div>
  );
}
