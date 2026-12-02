'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, PolicyRuleRow, RulesTable } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const today = () => new Date().toISOString().slice(0, 10);
const show = (r: PolicyRuleRow, v: string) => (r.unit === 'COUNT' ? v : formatAmount(v));
const SOURCE: Record<string, string> = { DEFAULT: 'Starting value', COMPANY: 'Company', FACILITY: 'Facility' };

/** The maintained rules table: dated values per company or facility, changed by one person and approved by another. */
export default function RulesPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const me = session.claims()?.sub;
  const [p, setP] = useState({ key: '', facilityId: '', value: '', effectiveFrom: today(), reason: '' });
  const [note, setNote] = useState('');
  const q = useQuery({ queryKey: ['treasury-rules', companyId], enabled: !!companyId, queryFn: () => api<RulesTable>(`/treasury/rules?companyId=${companyId}`) });
  const refresh = () => qc.invalidateQueries({ queryKey: ['treasury-rules'] });
  const propose = useMutation({ mutationFn: () => api('/treasury/rules', { method: 'POST', body: JSON.stringify({ companyId, ...p, facilityId: p.facilityId || undefined }) }), onSuccess: () => { setP({ key: '', facilityId: '', value: '', effectiveFrom: today(), reason: '' }); refresh(); } });
  const act = useMutation({ mutationFn: ({ id, action }: { id: string; action: 'approve' | 'reject' | 'withdraw' }) => api(`/treasury/rules/${id}/${action}`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) }), onSuccess: () => { setNote(''); refresh(); } });
  const rules = q.data?.rules ?? [];
  const chosen = rules.find((r) => r.key === p.key);
  const pending = rules.flatMap((r) => r.versions.filter((v) => v.status === 'DRAFT').map((v) => ({ rule: r, v })));
  const err = q.error ?? propose.error ?? act.error;

  return (
    <>
      <PageTitle title="Treasury rules" crumbs={[{ label: 'Treasury' }, { label: 'Rules' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 space-y-6 xl:col-span-8">
          {pending.length > 0 && (
            <Card>
              <CardHeader title="Waiting for approval" subtitle="The person who proposed a change cannot approve it" />
              <CardBody className="pb-0"><input className="input" placeholder="Note (needed to reject)" value={note} onChange={(e) => setNote(e.target.value)} /></CardBody>
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Rule</TH><TH>New value</TH><TH>From</TH><TH>Proposed by</TH><TH /></tr></THead>
                  <tbody>
                    {pending.map(({ rule, v }) => (
                      <TR key={v.id}>
                        <TD>{rule.name}{v.facility && <div className="text-xs text-dark-5">{v.facility.code} only</div>}</TD>
                        <TD>{show(rule, v.value)}<div className="text-xs text-dark-5">now {show(rule, rule.current.value)}</div></TD>
                        <TD>{formatDate(v.effectiveFrom)}</TD>
                        <TD>{v.proposedByName}<div className="max-w-xs truncate text-xs text-dark-5" title={v.reason}>{v.reason}</div></TD>
                        <TD className="space-x-1 whitespace-nowrap text-right">
                          {v.proposedBy === me ? <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ id: v.id, action: 'withdraw' })}>Withdraw</Button> : <>
                            <Button size="sm" variant="success" disabled={act.isPending} onClick={() => act.mutate({ id: v.id, action: 'approve' })}>Approve</Button>
                            <Button size="sm" variant="outline" disabled={act.isPending || note.length < 3} onClick={() => act.mutate({ id: v.id, action: 'reject' })}>Reject</Button>
                          </>}
                        </TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            </Card>
          )}
          <Card>
            <CardHeader title="Rules in force today" subtitle="A facility value overrides the company value for that facility" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Rule</TH><TH>Value</TH><TH>Set by</TH><TH>History</TH></tr></THead>
                <tbody>
                  {rules.map((r) => (
                    <TR key={r.key}>
                      <TD className="max-w-md">{r.name}<div className="text-xs text-dark-5">{r.help}</div></TD>
                      <TD className="whitespace-nowrap">
                        <span className="font-medium">{show(r, r.current.value)}</span>
                        {r.facilityValues.map((f) => <div key={f.facility.id} className="text-xs">{f.facility.code}: {show(r, f.value)}</div>)}
                      </TD>
                      <TD>{SOURCE[r.current.source]}{r.current.effectiveFrom && <div className="text-xs text-dark-5">from {formatDate(r.current.effectiveFrom)}</div>}</TD>
                      <TD>
                        {r.versions.filter((v) => v.status !== 'DRAFT').slice(0, 4).map((v) => (
                          <div key={v.id} className="text-xs"><StatusBadge status={v.status} className="mr-1 px-2 py-0" />{show(r, v.value)}{v.facility ? ` (${v.facility.code})` : ''} from {formatDate(v.effectiveFrom)} · {v.proposedByName}{v.decidedByName ? ` / ${v.decidedByName}` : ''}</div>
                        ))}
                        {!r.versions.some((v) => v.status !== 'DRAFT') && <span className="text-xs text-dark-5">never changed</span>}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
        <Card className="col-span-12 h-fit xl:col-span-4">
          <CardHeader title="Propose a change" subtitle="Takes effect from its date once another person approves it; earlier values stay on record" />
          <CardBody className="space-y-3 text-sm">
            <label className="block">Rule<select className="input mt-1" value={p.key} onChange={(e) => setP({ ...p, key: e.target.value, facilityId: '' })}><option value="">Choose…</option>{rules.map((r) => <option key={r.key} value={r.key}>{r.name}</option>)}</select></label>
            {chosen?.scope === 'FACILITY' && <label className="block">Applies to<select className="input mt-1" value={p.facilityId} onChange={(e) => setP({ ...p, facilityId: e.target.value })}><option value="">The whole company</option>{q.data?.facilities.map((f) => <option key={f.id} value={f.id}>{f.code} {f.name} only</option>)}</select></label>}
            <label className="block">New value{chosen && <span className="text-xs text-dark-5"> ({chosen.unit === 'COUNT' ? 'whole number' : 'amount'}, {chosen.min} to {chosen.max})</span>}<input className="input mt-1" inputMode="decimal" value={p.value} onChange={(e) => setP({ ...p, value: e.target.value })} /></label>
            <label className="block">From<input className="input mt-1" type="date" min={today()} value={p.effectiveFrom} onChange={(e) => setP({ ...p, effectiveFrom: e.target.value })} /></label>
            <label className="block">Why<textarea className="input mt-1" rows={3} value={p.reason} onChange={(e) => setP({ ...p, reason: e.target.value })} /></label>
            <Button disabled={propose.isPending || !p.key || !p.value || p.reason.length < 5} onClick={() => propose.mutate()}>Propose</Button>
            <p className="text-xs text-dark-5">Payment plan rules are proposed by credit control and approved by an AR approver; the rest by treasury.</p>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
