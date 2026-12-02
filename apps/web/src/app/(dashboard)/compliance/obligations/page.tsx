'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { OBLIGATION_FREQUENCIES, OBLIGATION_FREQUENCY_LABEL, OBLIGATION_KINDS, OBLIGATION_KIND_LABEL, ObligationFrequency, ObligationKind } from '@fintrack/shared';
import { api, ObligationList, ObligationRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount } from '@/lib/utils';

const blank = { code: '', name: '', kind: 'STATUTORY_RETURN', authority: 'KRA', frequency: 'MONTHLY', dueDay: '20', dueMonthsAfter: '1', annualAmount: '', ownerRole: '' };
const when = (o: Pick<ObligationRow, 'frequency' | 'dueDay' | 'dueMonthsAfter'>) =>
  o.frequency === 'INSTALMENT_TAX' ? `20 Apr, Jun, Sep, Dec` : `Day ${o.dueDay}, ${o.dueMonthsAfter} month${o.dueMonthsAfter === 1 ? '' : 's'} after the period`;

export default function ObligationsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['obligations', companyId], enabled: !!companyId, queryFn: () => api<ObligationList>(`/governance/compliance/obligations?companyId=${companyId}`) });
  const done = () => { qc.invalidateQueries({ queryKey: ['obligations'] }); qc.invalidateQueries({ queryKey: ['compliance-calendar'] }); };
  const act = useMutation({ mutationFn: (x: { method?: string; path: string; body: unknown }) => api(`/governance/compliance${x.path}`, { method: x.method ?? 'POST', body: JSON.stringify(x.body) }), onSuccess: done });
  const [f, setF] = useState(blank);
  const [editing, setEditing] = useState<{ id: string; annualAmount: string; dueDay: string } | null>(null);
  const d = q.data;
  return (
    <>
      <PageTitle title="Compliance obligations" crumbs={[{ label: 'Compliance', href: '/compliance' }, { label: 'Obligations' }]} />
      {q.error || act.error ? <div className="mb-4"><ErrorNotice error={q.error ?? act.error} /></div> : null}
      {d?.canAdmin && d.standard.length ? (
        <Card className="mb-4 2xl:mb-7">
          <CardHeader
            title="Standard Kenyan calendar"
            subtitle={`Not yet on the calendar: ${d.standard.map((s) => s.name).join(', ')}. Confirm the dates with finance before relying on them.`}
            action={<Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: '/obligations/standard', body: { companyId } })}>Add the standard calendar</Button>}
          />
          <CardBody />
        </Card>
      ) : null}
      <Card>
        <CardHeader title="What the company must file, pay or report" subtitle="Each obligation creates its due items a year ahead; instalment tax splits the estimated annual tax into four 25% payments." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Code</TH><TH>Obligation</TH><TH>Frequency</TH><TH>Due</TH><TH className="text-right">Annual estimate</TH><TH>Owner</TH><TH>Active</TH><TH></TH></tr></THead>
            <tbody>
              {d?.obligations.map((o) => (
                <TR key={o.id} data-testid={`obligation-${o.code}`}>
                  <TD className="font-mono text-xs">{o.code}</TD>
                  <TD className="font-medium text-dark dark:text-white">{o.name}<div className="text-xs font-normal text-dark-5">{OBLIGATION_KIND_LABEL[o.kind as ObligationKind] ?? o.kind} · {o.authority}</div></TD>
                  <TD>{OBLIGATION_FREQUENCY_LABEL[o.frequency as ObligationFrequency] ?? o.frequency}</TD>
                  <TD>
                    {editing?.id === o.id && o.frequency !== 'INSTALMENT_TAX' ? <input className="input h-9 w-20 py-1" aria-label="Due day" value={editing.dueDay} onChange={(e) => setEditing({ ...editing, dueDay: e.target.value })} /> : when(o)}
                  </TD>
                  <TD className="text-right tabular-nums">
                    {editing?.id === o.id && o.frequency === 'INSTALMENT_TAX' ? <input className="input h-9 w-36 py-1" aria-label="Annual estimate" inputMode="decimal" value={editing.annualAmount} onChange={(e) => setEditing({ ...editing, annualAmount: e.target.value })} /> : o.annualAmount ? formatAmount(o.annualAmount, '') : ''}
                  </TD>
                  <TD>{o.ownerName ?? o.ownerRole?.replace(/_/g, ' ').toLowerCase() ?? '—'}</TD>
                  <TD>
                    {d.canAdmin ? <input type="checkbox" aria-label={`${o.code} active`} checked={o.active} disabled={act.isPending} onChange={(e) => act.mutate({ method: 'PATCH', path: `/obligations/${o.id}`, body: { active: e.target.checked } })} /> : o.active ? 'Yes' : 'No'}
                  </TD>
                  <TD className="whitespace-nowrap text-right">
                    {d.canAdmin && editing?.id === o.id ? (
                      <>
                        <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ method: 'PATCH', path: `/obligations/${o.id}`, body: o.frequency === 'INSTALMENT_TAX' ? { annualAmount: editing.annualAmount || null } : { dueDay: Number(editing.dueDay) } }, { onSuccess: () => setEditing(null) })}>Save</Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                      </>
                    ) : d.canAdmin ? <Button size="sm" variant="outline" onClick={() => setEditing({ id: o.id, annualAmount: o.annualAmount ?? '', dueDay: String(o.dueDay) })}>Change</Button> : null}
                  </TD>
                </TR>
              ))}
              {!d?.obligations.length && <EmptyRow cols={8}>{q.isLoading ? 'Loading…' : 'No obligations yet.'}</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
      {d?.canAdmin ? (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title="Add an obligation" subtitle="For a return or report the standard calendar does not cover (compliance:admin)." />
          <CardBody className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
            <div><label className="label" htmlFor="oc">Code</label><input id="oc" className="input" placeholder="e.g. NITA-LEVY" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></div>
            <div className="xl:col-span-2"><label className="label" htmlFor="on">Name</label><input id="on" className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
            <div><label className="label" htmlFor="oa">Authority</label><input id="oa" className="input" value={f.authority} onChange={(e) => setF({ ...f, authority: e.target.value })} /></div>
            <div><label className="label" htmlFor="ok">Kind</label><select id="ok" className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{OBLIGATION_KINDS.map((k) => <option key={k} value={k}>{OBLIGATION_KIND_LABEL[k]}</option>)}</select></div>
            <div><label className="label" htmlFor="of">Frequency</label><select id="of" className="input" value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value })}>{OBLIGATION_FREQUENCIES.map((k) => <option key={k} value={k}>{OBLIGATION_FREQUENCY_LABEL[k]}</option>)}</select></div>
            {f.frequency === 'INSTALMENT_TAX' ? (
              <div><label className="label" htmlFor="oam">Estimated tax for the year</label><input id="oam" className="input" inputMode="decimal" value={f.annualAmount} onChange={(e) => setF({ ...f, annualAmount: e.target.value })} /></div>
            ) : (
              <>
                <div><label className="label" htmlFor="od">Due day</label><input id="od" className="input" inputMode="numeric" value={f.dueDay} onChange={(e) => setF({ ...f, dueDay: e.target.value })} /></div>
                <div><label className="label" htmlFor="om">Months after the period</label><input id="om" className="input" inputMode="numeric" value={f.dueMonthsAfter} onChange={(e) => setF({ ...f, dueMonthsAfter: e.target.value })} /></div>
              </>
            )}
            <div><label className="label" htmlFor="or">Owner role</label><input id="or" className="input" placeholder="e.g. CHIEF_ACCOUNTANT" value={f.ownerRole} onChange={(e) => setF({ ...f, ownerRole: e.target.value })} /></div>
            <div className="flex items-end">
              <Button
                size="sm"
                disabled={act.isPending || f.code.length < 2 || f.name.trim().length < 3}
                onClick={() => act.mutate({
                  path: '/obligations',
                  body: {
                    companyId, code: f.code, name: f.name, kind: f.kind, authority: f.authority, frequency: f.frequency,
                    dueDay: f.frequency === 'INSTALMENT_TAX' ? 20 : Number(f.dueDay), dueMonthsAfter: f.frequency === 'INSTALMENT_TAX' ? 0 : Number(f.dueMonthsAfter),
                    annualAmount: f.annualAmount || undefined, ownerRole: f.ownerRole || undefined,
                  },
                }, { onSuccess: () => setF(blank) })}
              >Add obligation</Button>
            </div>
          </CardBody>
        </Card>
      ) : null}
    </>
  );
}
