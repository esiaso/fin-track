'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, KpiAssignment, KpiPerson, Payer } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const DEBTOR_TYPES = ['SHA', 'PRIVATE_INSURER', 'CORPORATE', 'GOVERNMENT', 'DONOR', 'STAFF'];
const today = () => new Date().toISOString().slice(0, 10);

export default function Portfolios() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const list = useQuery({ queryKey: ['kpi-assignments', companyId], enabled, queryFn: () => api<KpiAssignment[]>(`/kpis/assignments?companyId=${companyId}`) });
  const people = useQuery({ queryKey: ['kpi-people', companyId], enabled, queryFn: () => api<KpiPerson[]>(`/kpis/people?companyId=${companyId}`) });
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const [f, setF] = useState({ userId: '', role: 'DEBT_OFFICER', scope: 'payer', payerId: '', debtorType: 'CORPORATE', effectiveFrom: today() });
  const refresh = () => qc.invalidateQueries({ queryKey: ['kpi-assignments'] });
  const create = useMutation({
    mutationFn: () => api('/kpis/assignments', { method: 'POST', body: JSON.stringify({ companyId, userId: f.userId, role: f.role, effectiveFrom: f.effectiveFrom, ...(f.scope === 'payer' ? { payerId: f.payerId } : f.scope === 'type' ? { debtorType: f.debtorType } : { patients: true }) }) }),
    onSuccess: refresh,
  });
  const end = useMutation({ mutationFn: (id: string) => api(`/kpis/assignments/${id}/end`, { method: 'POST', body: JSON.stringify({ effectiveTo: today() }) }), onSuccess: refresh });
  const officers = (people.data ?? []).filter((p) => p.roles.includes(f.role));
  const err = list.error ?? people.error ?? create.error ?? end.error;

  return (
    <>
      <PageTitle title="Officer portfolios" crumbs={[{ label: 'Performance' }, { label: 'Portfolios' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Who owns which debtors" subtitle="Collections KPIs are attributed through these portfolios; claims are attributed to the officer who submitted them, then to the payer portfolio" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Officer</TH><TH>Role</TH><TH>Portfolio</TH><TH>From</TH><TH>To</TH><TH /></tr></THead>
              <tbody>
                {(list.data ?? []).map((a) => (
                  <TR key={a.id}>
                    <TD className="font-medium">{a.user?.name ?? a.userId}</TD>
                    <TD>{a.role.replace('_', ' ').toLowerCase()}</TD>
                    <TD>{a.payer ? `${a.payer.code} ${a.payer.name}` : a.debtorType ? `All ${a.debtorType.replace('_', ' ').toLowerCase()} debtors` : 'Patients (self-pay)'}</TD>
                    <TD>{formatDate(a.effectiveFrom)}</TD>
                    <TD>{a.effectiveTo ? formatDate(a.effectiveTo) : 'open'}</TD>
                    <TD className="text-right">{!a.effectiveTo && <Button size="sm" variant="ghost" disabled={end.isPending} onClick={() => end.mutate(a.id)}>End today</Button>}</TD>
                  </TR>
                ))}
                {!list.isLoading && !list.data?.length && <EmptyRow cols={6}>No portfolios yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Assign a portfolio" subtitle="Exactly one of a payer, a debtor type or self-pay patients" />
          <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
            <div><label className="label">Role</label><select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value, userId: '', scope: e.target.value === 'CLAIMS_OFFICER' ? 'payer' : f.scope })}><option value="DEBT_OFFICER">Debt officer</option><option value="CLAIMS_OFFICER">Claims officer</option></select></div>
            <div><label className="label">Officer</label><select className="input" value={f.userId} onChange={(e) => setF({ ...f, userId: e.target.value })}><option value="">Select…</option>{officers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
            <div><label className="label">Scope</label><select className="input" value={f.scope} disabled={f.role === 'CLAIMS_OFFICER'} onChange={(e) => setF({ ...f, scope: e.target.value })}><option value="payer">One payer</option><option value="type">A debtor type</option><option value="patients">Self-pay patients</option></select></div>
            {f.scope === 'payer' && <div><label className="label">Payer</label><select className="input" value={f.payerId} onChange={(e) => setF({ ...f, payerId: e.target.value })}><option value="">Select…</option>{(payers.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.code} · {p.name}</option>)}</select></div>}
            {f.scope === 'type' && <div><label className="label">Debtor type</label><select className="input" value={f.debtorType} onChange={(e) => setF({ ...f, debtorType: e.target.value })}>{DEBTOR_TYPES.map((t) => <option key={t} value={t}>{t.replace('_', ' ').toLowerCase()}</option>)}</select></div>}
            <div><label className="label">From</label><input type="date" className="input" value={f.effectiveFrom} onChange={(e) => setF({ ...f, effectiveFrom: e.target.value })} /></div>
            <Button className="md:col-span-2 2xl:col-span-1" disabled={create.isPending || !f.userId || (f.scope === 'payer' && !f.payerId)} onClick={() => create.mutate()}>Assign</Button>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
