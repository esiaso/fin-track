'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Account, api, AssetCandidate, AssetCategoryRow, AssetDisposalRow, AssetRow, Company } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

type Source = 'AP_INVOICE' | 'RECLASS' | 'OPENING';
const SOURCES: { v: Source; label: string }[] = [
  { v: 'AP_INVOICE', label: 'Supplier invoice line' },
  { v: 'RECLASS', label: 'Work in progress' },
  { v: 'OPENING', label: 'Opening balance' },
];
const STATUS_LABEL: Record<string, string> = { DRAFT: 'Awaiting approval', ACTIVE: 'In use', FULLY_DEPRECIATED: 'Fully depreciated', DISPOSED: 'Disposed', REJECTED: 'Rejected', CANCELLED: 'Cancelled' };
const today = () => new Date().toISOString().slice(0, 10);

export default function AssetRegisterPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [status, setStatus] = useState('');
  const assets = useQuery({ queryKey: ['assets', companyId, status], enabled, queryFn: () => api<AssetRow[]>(`/assets?companyId=${companyId}${status ? `&status=${status}` : ''}`) });
  const categories = useQuery({ queryKey: ['asset-categories', companyId], enabled, queryFn: () => api<AssetCategoryRow[]>(`/assets/categories?companyId=${companyId}`) });
  const candidates = useQuery({ queryKey: ['asset-candidates', companyId], enabled, queryFn: () => api<AssetCandidate[]>(`/assets/candidates?companyId=${companyId}`) });
  const disposals = useQuery({ queryKey: ['asset-disposals', companyId], enabled, queryFn: () => api<AssetDisposalRow[]>(`/assets/disposals?companyId=${companyId}`) });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];

  const blank = { source: 'AP_INVOICE' as Source, candidate: '', categoryId: '', facilityId: '', sourceAccountId: '', description: '', tagNo: '', serialNo: '', cost: '', inServiceDate: today(), postingDate: '', residualValue: '', usefulLifeMonths: '', openingAccumulated: '', openingInLedger: false };
  const [f, setF] = useState(blank);
  const set = (k: keyof typeof blank, v: string | boolean) => setF({ ...f, [k]: v });
  const cand = candidates.data?.find((c) => `${c.apInvoiceId}:${c.lineNo}` === f.candidate);
  const accumIds = new Set((categories.data ?? []).map((c) => c.accumAccountId));
  const wipAccounts = (accounts.data ?? []).filter((a) => a.type === 'ASSET' && a.controlType === 'NONE' && !accumIds.has(a.id) && !(categories.data ?? []).some((c) => c.costAccountId === a.id));

  const refresh = () => ['assets', 'asset-candidates', 'asset-disposals', 'asset-categories', 'close-checklist'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({
    mutationFn: () =>
      api<AssetRow>('/assets', {
        method: 'POST',
        body: JSON.stringify({
          companyId, source: f.source, categoryId: f.categoryId, description: f.description, tagNo: f.tagNo || undefined, serialNo: f.serialNo || undefined,
          apInvoiceId: cand?.apInvoiceId, apInvoiceLineNo: cand?.lineNo, sourceAccountId: f.source === 'RECLASS' ? f.sourceAccountId : undefined,
          facilityId: f.facilityId || undefined, cost: f.cost || undefined, inServiceDate: f.inServiceDate, postingDate: f.postingDate || undefined,
          residualValue: f.residualValue || undefined, usefulLifeMonths: f.usefulLifeMonths ? Number(f.usefulLifeMonths) : undefined,
          openingAccumulated: f.source === 'OPENING' && f.openingAccumulated ? f.openingAccumulated : undefined, openingInLedger: f.source === 'OPENING' ? f.openingInLedger : undefined,
        }),
      }),
    onSuccess: () => { setF(blank); refresh(); },
  });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: refresh });
  const err = assets.error ?? categories.error ?? candidates.error ?? create.error ?? act.error ?? disposals.error;
  const reject = (path: string) => { const reason = window.prompt('Reason'); if (reason) act.mutate({ path, body: { reason } }); };
  const waitingDisposals = (disposals.data ?? []).filter((x) => x.status === 'DRAFT');

  const paged = usePagedRows(assets.data, status);
  return (
    <>
      <PageTitle title="Asset register" crumbs={[{ label: 'Fixed assets' }, { label: 'Asset register' }]} action={<ExportButtons section="ASSET_REGISTER" params={{ asOf: today() }} />} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}

      <Card>
        <CardHeader
          title="Assets"
          subtitle="Capitalised by one person (asset:manage) and approved by another (asset:approve). Net book value is cost less depreciation posted so far."
          action={
            <select className="input w-auto" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All statuses</option>
              {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          }
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Asset</TH><TH>Description</TH><TH>Category</TH><TH>Facility</TH><TH>In service</TH><TH className="text-right">Cost</TH><TH className="text-right">Depreciated</TH><TH className="text-right">Net book value</TH><TH>Status</TH><TH /></tr></THead>
            <tbody>
              {paged.rows.map((a) => (
                <TR key={a.id}>
                  <TD className="font-medium text-dark dark:text-white"><Link className="hover:text-primary" href={`/assets/${a.id}`}>{a.assetNo}</Link></TD>
                  <TD className="max-w-[260px] whitespace-normal">{a.description}{a.tagNo ? <div className="text-xs">Tag {a.tagNo}</div> : null}</TD>
                  <TD>{a.category?.name}</TD>
                  <TD>{a.facility?.code}</TD>
                  <TD>{formatDate(a.inServiceDate)}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(a.cost, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(a.accumulatedDepreciation, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(a.netBookValue, '')}</TD>
                  <TD><StatusBadge status={a.status} label={STATUS_LABEL[a.status]} />{a.rejectReason ? <div className="mt-0.5 max-w-[200px] whitespace-normal text-xs">{a.rejectReason}</div> : null}</TD>
                  <TD className="text-right">
                    {a.status === 'DRAFT' && (
                      <div className="flex justify-end gap-2">
                        <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/assets/${a.id}/approve` })}>Approve</Button>
                        <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => reject(`/assets/${a.id}/reject`)}>Reject</Button>
                      </div>
                    )}
                  </TD>
                </TR>
              ))}
              {!assets.isLoading && !assets.data?.length && <EmptyRow cols={10}>No assets yet. Capitalise one below.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['asset', 'assets']} />
        </div>
      </Card>

      {waitingDisposals.length ? (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title="Disposals waiting for approval" subtitle="Depreciation must be posted to the end of the month before the disposal. Nothing is charged for the disposal month." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Disposal</TH><TH>Asset</TH><TH>Date</TH><TH className="text-right">Proceeds</TH><TH>Reason</TH><TH /></tr></THead>
              <tbody>
                {waitingDisposals.map((x) => (
                  <TR key={x.id}>
                    <TD className="font-medium text-dark dark:text-white">{x.disposalNo}</TD>
                    <TD><Link className="hover:text-primary" href={`/assets/${x.assetId}`}>{x.asset?.assetNo}</Link><div className="text-xs">{x.asset?.description}</div></TD>
                    <TD>{formatDate(x.disposalDate)}</TD>
                    <TD className="text-right tabular-nums">{formatAmount(x.proceeds, '')}</TD>
                    <TD className="max-w-[260px] whitespace-normal">{x.reason}</TD>
                    <TD className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/assets/disposals/${x.id}/approve` })}>Approve & post</Button>
                        <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => reject(`/assets/disposals/${x.id}/reject`)}>Reject</Button>
                      </div>
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      ) : null}

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Capitalise an asset" subtitle="From a posted supplier invoice line on an asset account, from work in progress, or as an opening balance from a previous system." />
        <CardBody>
          <form className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
            <div>
              <label className="label" htmlFor="fa-source">Comes from</label>
              <select id="fa-source" className="input" value={f.source} onChange={(e) => setF({ ...blank, source: e.target.value as Source, inServiceDate: f.inServiceDate })}>
                {SOURCES.map((s) => <option key={s.v} value={s.v}>{s.label}</option>)}
              </select>
            </div>
            {f.source === 'AP_INVOICE' ? (
              <div className="md:col-span-2 xl:col-span-3">
                <label className="label" htmlFor="fa-line">Invoice line</label>
                <select id="fa-line" className="input" value={f.candidate} onChange={(e) => { const c = candidates.data?.find((x) => `${x.apInvoiceId}:${x.lineNo}` === e.target.value); setF({ ...f, candidate: e.target.value, description: f.description || c?.description || '' }); }}>
                  <option value="">Choose a line ({candidates.data?.length ?? 0} not yet capitalised)</option>
                  {candidates.data?.map((c) => <option key={`${c.apInvoiceId}:${c.lineNo}`} value={`${c.apInvoiceId}:${c.lineNo}`}>{c.invoiceNumber} line {c.lineNo} · {c.supplierName} · {c.description} · {c.accountCode} · {formatAmount(c.remaining, '')} left</option>)}
                </select>
              </div>
            ) : (
              <div>
                <label className="label" htmlFor="fa-facility">Facility</label>
                <select id="fa-facility" className="input" value={f.facilityId} onChange={(e) => set('facilityId', e.target.value)}>
                  <option value="">Choose</option>
                  {facilities.map((x) => <option key={x.id} value={x.id}>{x.code} · {x.name}</option>)}
                </select>
              </div>
            )}
            {f.source === 'RECLASS' ? (
              <div>
                <label className="label" htmlFor="fa-src-acct">From account</label>
                <select id="fa-src-acct" className="input" value={f.sourceAccountId} onChange={(e) => set('sourceAccountId', e.target.value)}>
                  <option value="">Choose (work in progress)</option>
                  {wipAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
                </select>
              </div>
            ) : null}
            <div>
              <label className="label" htmlFor="fa-cat">Category</label>
              <select id="fa-cat" className="input" value={f.categoryId} onChange={(e) => set('categoryId', e.target.value)}>
                <option value="">Choose</option>
                {categories.data?.filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name} ({c.costAccount?.code}, {c.usefulLifeMonths} months)</option>)}
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="label" htmlFor="fa-desc">Description</label>
              <input id="fa-desc" className="input" value={f.description} onChange={(e) => set('description', e.target.value)} placeholder="Patient monitor, ICU bay 4" />
            </div>
            <div>
              <label className="label" htmlFor="fa-tag">Tag number</label>
              <input id="fa-tag" className="input" value={f.tagNo} onChange={(e) => set('tagNo', e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="fa-serial">Serial number</label>
              <input id="fa-serial" className="input" value={f.serialNo} onChange={(e) => set('serialNo', e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="fa-cost">Cost (base currency)</label>
              <input id="fa-cost" className="input" inputMode="decimal" value={f.cost} onChange={(e) => set('cost', e.target.value)} placeholder={cand ? `${cand.remaining} (what is left)` : ''} />
            </div>
            <div>
              <label className="label" htmlFor="fa-in-service">In service from</label>
              <input id="fa-in-service" type="date" className="input" value={f.inServiceDate} onChange={(e) => set('inServiceDate', e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="fa-posting">Capitalisation date</label>
              <input id="fa-posting" type="date" className="input" value={f.postingDate} onChange={(e) => set('postingDate', e.target.value)} />
            </div>
            <div>
              <label className="label" htmlFor="fa-residual">Residual value</label>
              <input id="fa-residual" className="input" inputMode="decimal" value={f.residualValue} onChange={(e) => set('residualValue', e.target.value)} placeholder="0" />
            </div>
            <div>
              <label className="label" htmlFor="fa-life">Useful life (months)</label>
              <input id="fa-life" className="input" inputMode="numeric" value={f.usefulLifeMonths} onChange={(e) => set('usefulLifeMonths', e.target.value)} placeholder="Category default" />
            </div>
            {f.source === 'OPENING' ? (
              <>
                <div>
                  <label className="label" htmlFor="fa-open-acc">Depreciation brought in</label>
                  <input id="fa-open-acc" className="input" inputMode="decimal" value={f.openingAccumulated} onChange={(e) => set('openingAccumulated', e.target.value)} placeholder="0" />
                </div>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={f.openingInLedger} onChange={(e) => set('openingInLedger', e.target.checked)} />
                  Already in the ledger (opening trial balance), so post no journal
                </label>
              </>
            ) : null}
            <div className="flex items-end md:col-span-2 xl:col-span-4">
              <Button type="submit" disabled={create.isPending || !f.categoryId || f.description.trim().length < 2 || (f.source === 'AP_INVOICE' ? !cand : !f.facilityId || !f.cost) || (f.source === 'RECLASS' && !f.sourceAccountId)}>Capitalise for approval</Button>
            </div>
          </form>
        </CardBody>
      </Card>
    </>
  );
}
