'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Account, api, Company, PettyFloatRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const blank = { facilityId: '', code: '', name: '', custodianId: '', imprest: '', accountId: '', bankMappingKey: 'BANK:DEFAULT' };

/** Petty cash floats (imprest) per facility: what should be in each box, what is waiting, and the last count. */
export default function PettyCashPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [f, setF] = useState(blank);
  const floats = useQuery({ queryKey: ['petty-floats', companyId], enabled: !!companyId, queryFn: () => api<PettyFloatRow[]>(`/treasury/petty-cash/floats?companyId=${companyId}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled: !!companyId, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const custodians = useQuery({ queryKey: ['petty-custodians', companyId, f.facilityId], enabled: !!companyId && !!f.facilityId, retry: false, queryFn: () => api<{ id: string; displayName: string }[]>(`/treasury/petty-cash/custodians?companyId=${companyId}&facilityId=${f.facilityId}`) });
  const create = useMutation({ mutationFn: () => api('/treasury/petty-cash/floats', { method: 'POST', body: JSON.stringify({ companyId, ...f }) }), onSuccess: () => { setF(blank); qc.invalidateQueries({ queryKey: ['petty-floats'] }); } });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const assetAccounts = (accounts.data ?? []).filter((a) => a.type === 'ASSET' && a.isPostable && a.active && a.controlType === 'NONE');
  const err = floats.error ?? create.error;
  const set = (k: keyof typeof blank) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  return (
    <>
      <PageTitle title="Petty cash" crumbs={[{ label: 'Treasury' }, { label: 'Petty cash' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <Card className="col-span-12 xl:col-span-8">
          <CardHeader title="Floats" subtitle="In the box = imprest less paid vouchers not yet replenished" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Float</TH><TH>Custodian</TH><TH className="text-right">Imprest</TH><TH className="text-right">In the box</TH><TH className="text-right">Waiting approval</TH><TH>Last count</TH><TH>Status</TH></tr></THead>
              <tbody>
                {floats.data?.map((x) => (
                  <TR key={x.id}>
                    <TD><Link className="text-primary" href={`/treasury/petty-cash/${x.id}`}>{x.code}</Link><div className="text-xs text-dark-5">{x.name} · {x.facility?.code}</div></TD>
                    <TD>{x.custodianName}</TD>
                    <TD className="text-right">{formatAmount(x.imprest, x.currency)}</TD>
                    <TD className="text-right">{formatAmount(x.inBox, x.currency)}</TD>
                    <TD className="text-right">{x.pendingVouchers ? <>{formatAmount(x.pending, x.currency)}<div className="text-xs text-dark-5">{x.pendingVouchers} voucher{x.pendingVouchers === 1 ? '' : 's'}</div></> : '—'}</TD>
                    <TD>{x.lastCount ? <>{formatDate(x.lastCount.countedAt)}{Number(x.lastCount.difference) !== 0 && <div className="text-xs text-red">off by {formatAmount(x.lastCount.difference, x.currency)}</div>}</> : <span className="text-xs text-dark-5">never</span>}</TD>
                    <TD><StatusBadge status={x.status} /></TD>
                  </TR>
                ))}
                {!floats.isLoading && !floats.data?.length && <EmptyRow cols={7}>No petty cash floats yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 xl:col-span-4">
          <CardHeader title="Set up a float" subtitle="Funded from the bank once another person approves; the limit comes from the treasury rules" />
          <CardBody className="space-y-3 text-sm">
            <label className="block">Facility<select className="input mt-1" value={f.facilityId} onChange={set('facilityId')}><option value="">Choose…</option>{facilities.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></label>
            <label className="block">Code<input className="input mt-1" placeholder="PC-NBO-OPD" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></label>
            <label className="block">Name<input className="input mt-1" value={f.name} onChange={set('name')} /></label>
            <label className="block">Custodian<select className="input mt-1" value={f.custodianId} onChange={set('custodianId')} disabled={!f.facilityId}><option value="">{f.facilityId ? 'Choose…' : 'Pick a facility first'}</option>{custodians.data?.map((u) => <option key={u.id} value={u.id}>{u.displayName}</option>)}</select></label>
            <label className="block">Imprest<input className="input mt-1" inputMode="decimal" value={f.imprest} onChange={set('imprest')} /></label>
            <label className="block">Petty cash account<select className="input mt-1" value={f.accountId} onChange={set('accountId')}><option value="">Choose…</option>{assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</select></label>
            <label className="block">Funded from<input className="input mt-1" value={f.bankMappingKey} onChange={set('bankMappingKey')} /></label>
            <Button disabled={create.isPending || !f.facilityId || !f.custodianId || !f.accountId || !f.imprest || !f.code || !f.name} onClick={() => create.mutate()}>Propose float</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
