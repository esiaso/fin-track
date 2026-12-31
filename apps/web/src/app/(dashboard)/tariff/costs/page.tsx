'use client';

import { kenyaToday } from '@fintrack/shared';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ItemCostList, StaffRateList } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ImportCard } from '@/components/tariff/import-card';
import { formatAmount, formatDate } from '@/lib/utils';

const today = () => kenyaToday();
const RATE_LABEL: Record<string, string> = { PROPOSED: 'Awaiting approval', APPROVED: 'Approved', REJECTED: 'Rejected' };

export default function TariffCostsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const items = useQuery({ queryKey: ['tariff-items', companyId], enabled: !!companyId, queryFn: () => api<ItemCostList>(`/tariff/item-costs?companyId=${companyId}`) });
  const rates = useQuery({ queryKey: ['tariff-rates', companyId], enabled: !!companyId, queryFn: () => api<StaffRateList>(`/tariff/staff-rates?companyId=${companyId}`) });
  const [r, setR] = useState({ cadre: '', name: '', hourlyRate: '', effectiveFrom: today() });
  const propose = useMutation({ mutationFn: () => api('/tariff/staff-rates', { method: 'POST', body: JSON.stringify({ companyId, ...r }) }), onSuccess: () => { setR({ cadre: '', name: '', hourlyRate: '', effectiveFrom: today() }); qc.invalidateQueries({ queryKey: ['tariff-rates'] }); } });
  const decide = useMutation({ mutationFn: (x: { id: string; ok: boolean }) => api(`/tariff/staff-rates/${x.id}/${x.ok ? 'approve' : 'reject'}`, { method: 'POST' }), onSuccess: () => qc.invalidateQueries({ queryKey: ['tariff-rates'] }) });
  const err = items.error ?? rates.error ?? propose.error ?? decide.error;
  return (
    <>
      <PageTitle title="Costs for pricing" crumbs={[{ label: 'Tariff', href: '/tariff' }, { label: 'Costs' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 2xl:gap-7">
        <Card>
          <CardHeader title="Item costs" subtitle="The cost in force today for each consumable. New costs are added as new versions; earlier ones stay. SupplyTrack will send these later." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Item</TH><TH>Unit</TH><TH className="text-right">Unit cost</TH><TH>From</TH><TH>Versions</TH></tr></THead>
              <tbody>
                {items.data?.items.map((i) => (
                  <TR key={i.itemCode} data-testid={`item-${i.itemCode}`}>
                    <TD className="font-medium text-dark dark:text-white">{i.itemCode}<div className="text-xs font-normal text-dark-5">{i.name}</div></TD>
                    <TD>{i.unit}</TD>
                    <TD className="text-right">{formatAmount(i.unitCost, '')}</TD>
                    <TD>{formatDate(i.effectiveFrom)}</TD>
                    <TD>{i.versions}</TD>
                  </TR>
                ))}
                {!items.data?.items.length && <EmptyRow cols={5}>{items.isLoading ? 'Loading…' : 'No item costs yet. Import the cost list below.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card>
          <CardHeader title="Staff cost rates" subtitle="Cost per hour of each cadre (salary plus on-costs). One person proposes a rate; a second person with tariff approval approves it." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Cadre</TH><TH className="text-right">Per hour</TH><TH>From</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {rates.data?.rates.map((x) => (
                  <TR key={x.id} data-testid={`rate-${x.cadre}`} className={x.status === 'APPROVED' && !x.inForce ? 'opacity-60' : ''}>
                    <TD className="font-medium text-dark dark:text-white">{x.cadre}<div className="text-xs font-normal text-dark-5">{x.name} · proposed by {x.proposedBy}</div></TD>
                    <TD className="text-right">{formatAmount(x.hourlyRate, '')}</TD>
                    <TD>{formatDate(x.effectiveFrom)}</TD>
                    <TD><StatusBadge status={x.status} label={x.inForce ? 'In force' : RATE_LABEL[x.status]} />{x.decidedBy ? <div className="text-xs text-dark-5">{x.decidedBy}</div> : null}</TD>
                    <TD className="whitespace-nowrap">{x.canDecide ? <><Button size="sm" variant="success" disabled={decide.isPending} onClick={() => decide.mutate({ id: x.id, ok: true })}>Approve</Button> <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => decide.mutate({ id: x.id, ok: false })}>Reject</Button></> : null}</TD>
                  </TR>
                ))}
                {!rates.data?.rates.length && <EmptyRow cols={5}>{rates.isLoading ? 'Loading…' : 'No staff cost rates yet.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
          {rates.data?.canManage ? (
            <CardBody className="grid grid-cols-2 gap-3 border-t border-stroke text-sm dark:border-dark-3 sm:grid-cols-4">
              <div><label className="label" htmlFor="rc">Cadre code</label><input id="rc" className="input" placeholder="NURSE_RN" value={r.cadre} onChange={(e) => setR({ ...r, cadre: e.target.value.toUpperCase() })} /></div>
              <div><label className="label" htmlFor="rn">Name</label><input id="rn" className="input" value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} /></div>
              <div><label className="label" htmlFor="rh">Per hour</label><input id="rh" className="input" inputMode="decimal" value={r.hourlyRate} onChange={(e) => setR({ ...r, hourlyRate: e.target.value })} /></div>
              <div><label className="label" htmlFor="rf">From</label><input id="rf" type="date" className="input" min={today()} value={r.effectiveFrom} onChange={(e) => setR({ ...r, effectiveFrom: e.target.value })} /></div>
              <div><Button size="sm" disabled={propose.isPending || !/^[A-Z0-9_]{2,40}$/.test(r.cadre) || r.name.trim().length < 2 || !/^\d+(\.\d{1,4})?$/.test(r.hourlyRate)} onClick={() => propose.mutate()}>Propose rate</Button></div>
            </CardBody>
          ) : null}
        </Card>
      </div>
      {items.data?.canManage ? <ImportCard kind="ITEM_COSTS" title="Import item costs" help="CSV or Excel with columns item_code, name, unit, unit_cost and effective_from (optional, today if empty)." onDone={() => qc.invalidateQueries({ queryKey: ['tariff-items'] })} /> : null}
    </>
  );
}
