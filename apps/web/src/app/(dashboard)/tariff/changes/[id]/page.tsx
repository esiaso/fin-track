'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, TariffChangeDetail, TariffServiceList } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { CHANGE_STATUS_LABEL, COST_KIND_LABEL } from '@/components/tariff/labels';
import { formatAmount, formatDate } from '@/lib/utils';

type CostForm = { kind: 'ITEM' | 'STAFF' | 'OTHER'; ref: string; quantity: string; unitCost: string };
const blankLine = { serviceId: '', payerId: '', schemeCode: '', proposedPrice: '', note: '' };

export default function TariffChangePage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['tariff-change', id], queryFn: () => api<TariffChangeDetail>(`/tariff/changes/${id}`) });
  const r = q.data;
  const done = () => qc.invalidateQueries({ queryKey: ['tariff-change', id] });
  const post = (path: string, body: unknown = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const submit = useMutation({ mutationFn: () => post(`/tariff/changes/${id}/submit`), onSuccess: done });
  const withdraw = useMutation({ mutationFn: () => post(`/tariff/changes/${id}/withdraw`, {}), onSuccess: done });
  const remove = useMutation({ mutationFn: (lineId: string) => api(`/tariff/changes/lines/${lineId}`, { method: 'DELETE' }), onSuccess: done });
  const resend = useMutation({ mutationFn: () => post(`/tariff/changes/${id}/resend`), onSuccess: done });
  const [note, setNote] = useState('');
  const decide = useMutation({ mutationFn: (decision: 'APPROVE' | 'REJECT') => post(`/tariff/changes/${id}/decide`, { decision, note: note || undefined }), onSuccess: () => { setNote(''); done(); } });
  const err = q.error ?? submit.error ?? withdraw.error ?? remove.error ?? decide.error ?? resend.error;
  const cur = r?.currency ?? 'KES';
  return (
    <>
      <PageTitle title={r ? `${r.requestNo} ${r.title}` : 'Price change'} crumbs={[{ label: 'Tariff', href: '/tariff' }, { label: 'Price changes', href: '/tariff/changes' }, { label: r?.requestNo ?? '…' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {r ? (
        <>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
            <Card className="xl:col-span-2">
              <CardHeader title="Proposed prices" subtitle={`Margin is the proposed fee less the direct cost (items, staff time and other costs), as a share of the fee. Starts ${formatDate(r.appliedFrom ?? r.effectiveFrom)}.`} action={<StatusBadge status={r.status} label={CHANGE_STATUS_LABEL[r.status]} />} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Service</TH><TH>Payer</TH><TH className="text-right">Current</TH><TH className="text-right">Proposed</TH><TH className="text-right">Direct cost</TH><TH className="text-right">Margin</TH>{r.canEdit ? <TH /> : null}</tr></THead>
                  <tbody>
                    {r.lines.map((l) => (
                      <TR key={l.id} data-testid={`line-${l.serviceCode}-${l.payer?.code ?? 'CASH'}${l.schemeCode ? `-${l.schemeCode}` : ''}`}>
                        <TD className="font-medium text-dark dark:text-white">{l.serviceCode}<div className="text-xs font-normal text-dark-5">{l.serviceName}</div>
                          {l.costs.length ? <ul className="mt-1 text-xs font-normal text-dark-5">{l.costs.map((c) => <li key={c.id}>{c.description}: {c.quantity} × {c.unitCost}{c.kind === 'STAFF' ? '/h' : ''} = {c.cost}</li>)}</ul> : null}
                        </TD>
                        <TD>{l.payer ? l.payer.code : 'Cash'}{l.schemeCode ? <div className="text-xs text-dark-5">{l.schemeCode}</div> : null}</TD>
                        <TD className="text-right">{l.currentPrice ? formatAmount(l.currentPrice, cur) : 'New'}</TD>
                        <TD className="text-right">{formatAmount(l.proposedPrice, cur)}{l.changePct ? <div className="text-xs text-dark-5">{Number(l.changePct) > 0 ? '+' : ''}{l.changePct}%</div> : null}</TD>
                        <TD className="text-right">{formatAmount(l.directCost, cur)}</TD>
                        <TD className={`text-right ${Number(l.margin) < 0 ? 'text-red' : ''}`}>{formatAmount(l.margin, cur)}<div className="text-xs text-dark-5">{l.marginPct ? `${l.marginPct}%` : '—'}</div></TD>
                        {r.canEdit ? <TD><Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(l.id)}>Remove</Button></TD> : null}
                      </TR>
                    ))}
                    {!r.lines.length && <EmptyRow cols={r.canEdit ? 7 : 6}>No prices added yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <div className="space-y-4 2xl:space-y-7">
              <Card>
                <CardHeader title="Request" />
                <CardBody className="space-y-2 text-sm">
                  <p>{r.reason}</p>
                  <p className="text-dark-5">Requested by {r.requestedBy} on {formatDate(r.createdAt)}{r.submittedAt ? `; sent to the committee ${formatDate(r.submittedAt)}` : ''}.</p>
                  {r.publishedAt ? <p className="text-green" data-testid="published">{r.clinitrackStatus === 'ACCEPTED' ? 'Accepted by CliniTrack' : 'Published to CliniTrack'} {formatDate(r.publishedAt)}; prices start {formatDate(r.appliedFrom)}.</p> : null}
                  {r.clinitrackStatus === 'PENDING' ? <p data-testid="clinitrack">Approved. The prices start once CliniTrack accepts them; it is sent every few seconds.{r.clinitrackNote ? ` Last try: ${r.clinitrackNote}` : ''}</p> : null}
                  {r.clinitrackStatus === 'REFUSED' ? (
                    <div className="space-y-2" data-testid="clinitrack">
                      <p className="text-red">CliniTrack refused this change, so no price has changed. {r.clinitrackNote}</p>
                      {r.canResend ? <Button size="sm" variant="outline" disabled={resend.isPending} onClick={() => resend.mutate()}>Send to CliniTrack again</Button> : null}
                    </div>
                  ) : null}
                  {r.returnNote ? <p>Note: {r.returnNote}</p> : null}
                  <div className="flex flex-wrap gap-2 pt-2">
                    {r.canSubmit ? <Button size="sm" disabled={submit.isPending} onClick={() => submit.mutate()}>Send to the Tariff Committee</Button> : null}
                    {r.canWithdraw ? <Button size="sm" variant="outline" disabled={withdraw.isPending} onClick={() => withdraw.mutate()}>Withdraw</Button> : null}
                  </div>
                </CardBody>
              </Card>
              <Card>
                <CardHeader title="Tariff Committee" subtitle={`${r.approvalsSoFar} of ${r.approvalsRequired} approvals. The person who proposed the change cannot approve it.`} />
                <CardBody className="space-y-3 text-sm">
                  {r.approvals.length ? <ul className="space-y-1">{r.approvals.map((a) => <li key={a.name}>{a.decision === 'APPROVE' ? 'Approved' : 'Rejected'} by {a.name}, {formatDate(a.decidedAt)}{a.note ? `: ${a.note}` : ''}</li>)}</ul> : <p className="text-dark-5">No decisions yet.</p>}
                  {r.whyNotDecide ? <p className="text-dark-5">{r.whyNotDecide}.</p> : null}
                  {r.canDecide ? (
                    <div className="space-y-2 border-t border-stroke pt-3 dark:border-dark-3">
                      <label className="label" htmlFor="dn">Note (needed to reject)</label>
                      <input id="dn" className="input" value={note} onChange={(e) => setNote(e.target.value)} />
                      <div className="flex gap-2">
                        <Button size="sm" variant="success" disabled={decide.isPending} onClick={() => decide.mutate('APPROVE')}>Approve</Button>
                        <Button size="sm" variant="danger" disabled={decide.isPending || note.trim().length < 3} onClick={() => decide.mutate('REJECT')}>Reject</Button>
                      </div>
                    </div>
                  ) : null}
                </CardBody>
              </Card>
            </div>
          </div>
          {r.canEdit ? <AddLine r={r} onDone={done} /> : null}
        </>
      ) : null}
    </>
  );
}

function AddLine({ r, onDone }: { r: TariffChangeDetail; onDone: () => void }) {
  const services = useQuery({ queryKey: ['tariff-services', r.companyId, '', ''], queryFn: () => api<TariffServiceList>(`/tariff/services?companyId=${r.companyId}&active=true`) });
  const [f, setF] = useState(blankLine);
  const [costs, setCosts] = useState<CostForm[]>([]);
  const add = useMutation({
    mutationFn: () => api(`/tariff/changes/${r.id}/lines`, {
      method: 'POST',
      body: JSON.stringify({
        serviceId: f.serviceId, payerId: f.payerId || undefined, schemeCode: f.schemeCode || undefined, proposedPrice: f.proposedPrice, note: f.note || undefined,
        costs: costs.filter((c) => c.ref && c.quantity).map((c) => ({ kind: c.kind, ref: c.ref, quantity: c.quantity, unitCost: c.unitCost || undefined })),
      }),
    }),
    onSuccess: () => { setF(blankLine); setCosts([]); onDone(); },
  });
  const setCost = (i: number, patch: Partial<CostForm>) => setCosts(costs.map((c, n) => (n === i ? { ...c, ...patch } : c)));
  return (
    <Card className="mt-4 2xl:mt-7">
      <CardHeader title="Add a price" subtitle="Leave the payer empty for the cash price. Item and staff costs use the cost lists in force on the start date unless you enter a unit cost." />
      <CardBody className="space-y-3 text-sm">
        {add.error ? <ErrorNotice error={add.error} /> : null}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <div className="xl:col-span-2"><label className="label" htmlFor="ls">Service</label><select id="ls" className="input" value={f.serviceId} onChange={(e) => setF({ ...f, serviceId: e.target.value })}><option value="">Choose…</option>{services.data?.services.map((s) => <option key={s.id} value={s.id}>{s.code} {s.name}</option>)}</select></div>
          <div><label className="label" htmlFor="lp">Payer</label><select id="lp" className="input" value={f.payerId} onChange={(e) => setF({ ...f, payerId: e.target.value })}><option value="">Cash price</option>{r.payers.map((p) => <option key={p.id} value={p.id}>{p.code} {p.name}</option>)}</select></div>
          <div><label className="label" htmlFor="lsc">Scheme</label><input id="lsc" className="input" placeholder="optional" disabled={!f.payerId} value={f.schemeCode} onChange={(e) => setF({ ...f, schemeCode: e.target.value })} /></div>
          <div><label className="label" htmlFor="lpp">Proposed price</label><input id="lpp" className="input" inputMode="decimal" value={f.proposedPrice} onChange={(e) => setF({ ...f, proposedPrice: e.target.value })} /></div>
        </div>
        <div className="space-y-2">
          {costs.map((c, i) => (
            <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-5" data-testid={`cost-${i}`}>
              <select className="input" aria-label="Cost kind" value={c.kind} onChange={(e) => setCost(i, { kind: e.target.value as CostForm['kind'] })}>{Object.entries(COST_KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
              <input className="input" aria-label="Cost reference" placeholder={c.kind === 'ITEM' ? 'Item code' : c.kind === 'STAFF' ? 'Cadre' : 'Label'} value={c.ref} onChange={(e) => setCost(i, { ref: e.target.value })} />
              <input className="input" aria-label="Cost quantity" placeholder={c.kind === 'STAFF' ? 'Minutes' : 'Quantity'} value={c.quantity} onChange={(e) => setCost(i, { quantity: e.target.value })} />
              <input className="input" aria-label="Unit cost" placeholder={c.kind === 'OTHER' ? 'Unit cost' : 'From the cost list'} value={c.unitCost} onChange={(e) => setCost(i, { unitCost: e.target.value })} />
              <Button size="sm" variant="ghost" onClick={() => setCosts(costs.filter((_, n) => n !== i))}>Remove</Button>
            </div>
          ))}
          <Button size="sm" variant="outline" onClick={() => setCosts([...costs, { kind: 'ITEM', ref: '', quantity: '1', unitCost: '' }])}>Add a cost</Button>
        </div>
        <div className="flex items-end gap-3">
          <div className="flex-1"><label className="label" htmlFor="ln">Note</label><input id="ln" className="input" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></div>
          <Button size="sm" disabled={add.isPending || !f.serviceId || !/^\d+(\.\d{1,4})?$/.test(f.proposedPrice)} onClick={() => add.mutate()}>Add price</Button>
        </div>
      </CardBody>
    </Card>
  );
}
