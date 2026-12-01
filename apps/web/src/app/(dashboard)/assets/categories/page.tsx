'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Account, api, AssetCategoryRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

export default function AssetCategoriesPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const cats = useQuery({ queryKey: ['asset-categories', companyId], enabled, queryFn: () => api<AssetCategoryRow[]>(`/assets/categories?companyId=${companyId}`) });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const blank = { code: '', name: '', costAccountId: '', accumAccountId: '', expenseAccountId: '', method: 'STRAIGHT_LINE', usefulLifeMonths: '60', annualRate: '' };
  const [f, setF] = useState(blank);
  const set = (k: keyof typeof blank, v: string) => setF({ ...f, [k]: v });
  const assetAccts = (accounts.data ?? []).filter((a) => a.type === 'ASSET' && a.controlType === 'NONE');
  const expenseAccts = (accounts.data ?? []).filter((a) => a.type === 'EXPENSE');
  const refresh = () => qc.invalidateQueries({ queryKey: ['asset-categories'] });
  const create = useMutation({
    mutationFn: () => api('/assets/categories', { method: 'POST', body: JSON.stringify({ companyId, ...f, usefulLifeMonths: Number(f.usefulLifeMonths), annualRate: f.method === 'REDUCING_BALANCE' ? f.annualRate : undefined }) }),
    onSuccess: () => { setF(blank); refresh(); },
  });
  const update = useMutation({ mutationFn: (x: { id: string; body: unknown }) => api(`/assets/categories/${x.id}`, { method: 'PATCH', body: JSON.stringify(x.body) }), onSuccess: refresh });

  return (
    <>
      <PageTitle title="Asset categories" crumbs={[{ label: 'Fixed assets', href: '/assets' }, { label: 'Categories' }]} />
      {cats.error || create.error || update.error ? <div className="mb-4"><ErrorNotice error={cats.error ?? create.error ?? update.error} /></div> : null}
      <Card>
        <CardHeader title="Categories" subtitle="Each category books cost, accumulated depreciation and the depreciation charge to its own accounts. Life and method are the defaults for new assets; the accounts never change." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Category</TH><TH>Cost</TH><TH>Accumulated depreciation</TH><TH>Charge</TH><TH>Method</TH><TH className="text-right">Life (months)</TH><TH className="text-right">Assets</TH><TH /></tr></THead>
            <tbody>
              {(cats.data ?? []).map((c) => (
                <TR key={c.id}>
                  <TD className="font-medium text-dark dark:text-white">{c.name}<div className="text-xs font-normal">{c.code}{c.active ? '' : ' · inactive'}</div></TD>
                  <TD>{c.costAccount?.code} <span className="text-xs">{c.costAccount?.name}</span></TD>
                  <TD>{c.accumAccount?.code} <span className="text-xs">{c.accumAccount?.name}</span></TD>
                  <TD>{c.expenseAccount?.code} <span className="text-xs">{c.expenseAccount?.name}</span></TD>
                  <TD>{c.method === 'STRAIGHT_LINE' ? 'Straight line' : `Reducing balance ${Number(c.annualRate) * 100}%`}</TD>
                  <TD className="text-right tabular-nums">{c.usefulLifeMonths}</TD>
                  <TD className="text-right tabular-nums">{c.assets}</TD>
                  <TD className="text-right">
                    <Button size="sm" variant="ghost" disabled={update.isPending} onClick={() => update.mutate({ id: c.id, body: { active: !c.active } })}>{c.active ? 'Deactivate' : 'Activate'}</Button>
                  </TD>
                </TR>
              ))}
              {!cats.isLoading && !cats.data?.length && <EmptyRow cols={8}>No categories.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="New category" subtitle="Needs asset:approve (chief accountant or finance controller)." />
        <CardBody>
          <form className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
            <div><label className="label" htmlFor="c-code">Code</label><input id="c-code" className="input" value={f.code} onChange={(e) => set('code', e.target.value)} placeholder="BUILDINGS" /></div>
            <div className="xl:col-span-3"><label className="label" htmlFor="c-name">Name</label><input id="c-name" className="input" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="Buildings and improvements" /></div>
            {([['costAccountId', 'Cost account', assetAccts], ['accumAccountId', 'Accumulated depreciation account', assetAccts], ['expenseAccountId', 'Depreciation charge account', expenseAccts]] as const).map(([k, label, list]) => (
              <div key={k}>
                <label className="label" htmlFor={`c-${k}`}>{label}</label>
                <select id={`c-${k}`} className="input" value={f[k]} onChange={(e) => set(k, e.target.value)}>
                  <option value="">Choose</option>
                  {list.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
                </select>
              </div>
            ))}
            <div>
              <label className="label" htmlFor="c-method">Method</label>
              <select id="c-method" className="input" value={f.method} onChange={(e) => set('method', e.target.value)}>
                <option value="STRAIGHT_LINE">Straight line</option>
                <option value="REDUCING_BALANCE">Reducing balance</option>
              </select>
            </div>
            <div><label className="label" htmlFor="c-life">Useful life (months)</label><input id="c-life" className="input" inputMode="numeric" value={f.usefulLifeMonths} onChange={(e) => set('usefulLifeMonths', e.target.value)} /></div>
            {f.method === 'REDUCING_BALANCE' ? <div><label className="label" htmlFor="c-rate">Annual rate</label><input id="c-rate" className="input" value={f.annualRate} onChange={(e) => set('annualRate', e.target.value)} placeholder="0.25" /></div> : null}
            <div className="flex items-end"><Button type="submit" disabled={create.isPending || !f.code || !f.name || !f.costAccountId || !f.accumAccountId || !f.expenseAccountId}>Create category</Button></div>
          </form>
        </CardBody>
      </Card>
    </>
  );
}
