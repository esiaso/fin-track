'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, Company, LicenceList, LicenceRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { DocumentsPanel } from '@/components/governance/documents-panel';
import { LICENCE_LABEL } from '@/components/governance/labels';
import { formatDate } from '@/lib/utils';

const blank = { name: '', authority: '', licenceNo: '', facilityId: '', expiryDate: '', reminderDays: '60', ownerUserId: '' };

export default function LicencesPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['licences', companyId], enabled: !!companyId, queryFn: () => api<LicenceList>(`/governance/compliance/licences?companyId=${companyId}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const done = () => qc.invalidateQueries({ queryKey: ['licences'] });
  const create = useMutation({ mutationFn: (b: unknown) => api('/governance/compliance/licences', { method: 'POST', body: JSON.stringify(b) }), onSuccess: () => { setF(blank); done(); } });
  const [f, setF] = useState(blank);
  const [selected, setSelected] = useState<string | null>(null);
  const d = q.data;
  const lic = d?.licences.find((l) => l.id === selected) ?? null;
  return (
    <>
      <PageTitle title="Licences and renewals" crumbs={[{ label: 'Compliance', href: '/compliance' }, { label: 'Licences' }]} />
      {q.error || create.error ? <div className="mb-4"><ErrorNotice error={q.error ?? create.error} /></div> : null}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="Regulatory licences" subtitle="The owner (or the compliance administrators) is emailed when a licence enters its reminder window and again if it expires." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Licence</TH><TH>Facility</TH><TH>Expires</TH><TH>Owner</TH><TH>State</TH></tr></THead>
              <tbody>
                {d?.licences.map((l) => (
                  <TR key={l.id} data-testid={`licence-${l.licenceNo ?? l.id}`} className={`cursor-pointer ${selected === l.id ? 'bg-gray-2 dark:bg-white/5' : ''} ${l.active ? '' : 'opacity-60'}`} onClick={() => setSelected(l.id)}>
                    <TD className="font-medium text-dark dark:text-white">{l.name}<div className="text-xs font-normal text-dark-5">{l.authority}{l.licenceNo ? ` · ${l.licenceNo}` : ''}</div></TD>
                    <TD>{l.facility?.name ?? 'Company'}</TD>
                    <TD className="whitespace-nowrap">{formatDate(l.expiryDate)}<div className="text-xs text-dark-5">{l.daysLeft < 0 ? `${-l.daysLeft} days ago` : `${l.daysLeft} days left`}</div></TD>
                    <TD>{l.owner?.name ?? '—'}</TD>
                    <TD><StatusBadge status={l.state} label={LICENCE_LABEL[l.state]} /></TD>
                  </TR>
                ))}
                {!d?.licences.length && <EmptyRow cols={5}>{q.isLoading ? 'Loading…' : 'No licences recorded.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="space-y-4 2xl:space-y-7">
          {lic ? <LicenceCard key={lic.id} l={lic} canManage={!!d?.canManage} onDone={done} /> : <Card><CardBody className="text-sm text-dark-5">Choose a licence to see its history, attach the certificate or record a renewal.</CardBody></Card>}
        </div>
      </div>
      {d?.canManage ? (
        <Card className="mt-4 2xl:mt-7">
          <CardHeader title="Add a licence" />
          <CardBody className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
            <div className="xl:col-span-2"><label className="label" htmlFor="ln">Name</label><input id="ln" className="input" placeholder="e.g. Hospital operating licence" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
            <div><label className="label" htmlFor="la">Authority</label><input id="la" className="input" placeholder="e.g. KMPDC" value={f.authority} onChange={(e) => setF({ ...f, authority: e.target.value })} /></div>
            <div><label className="label" htmlFor="lno">Licence number</label><input id="lno" className="input" value={f.licenceNo} onChange={(e) => setF({ ...f, licenceNo: e.target.value })} /></div>
            <div><label className="label" htmlFor="lf">Facility</label><select id="lf" className="input" value={f.facilityId} onChange={(e) => setF({ ...f, facilityId: e.target.value })}><option value="">Whole company</option>{facilities.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
            <div><label className="label" htmlFor="le">Expiry date</label><input id="le" type="date" className="input" value={f.expiryDate} onChange={(e) => setF({ ...f, expiryDate: e.target.value })} /></div>
            <div><label className="label" htmlFor="lr">Remind days before</label><input id="lr" className="input" inputMode="numeric" value={f.reminderDays} onChange={(e) => setF({ ...f, reminderDays: e.target.value })} /></div>
            <div><label className="label" htmlFor="lo">Owner</label><select id="lo" className="input" value={f.ownerUserId} onChange={(e) => setF({ ...f, ownerUserId: e.target.value })}><option value="">Compliance administrators</option>{d.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
            <div className="flex items-end">
              <Button size="sm" disabled={create.isPending || f.name.trim().length < 3 || f.authority.trim().length < 2 || !f.expiryDate} onClick={() => create.mutate({ companyId, name: f.name, authority: f.authority, licenceNo: f.licenceNo || undefined, facilityId: f.facilityId || undefined, expiryDate: f.expiryDate, reminderDays: Number(f.reminderDays), ownerUserId: f.ownerUserId || undefined })}>Add licence</Button>
            </div>
          </CardBody>
        </Card>
      ) : null}
    </>
  );
}

function LicenceCard({ l, canManage, onDone }: { l: LicenceRow; canManage: boolean; onDone: () => void }) {
  const [r, setR] = useState({ newExpiry: '', reference: '' });
  const renew = useMutation({ mutationFn: () => api(`/governance/compliance/licences/${l.id}/renew`, { method: 'POST', body: JSON.stringify({ newExpiry: r.newExpiry, reference: r.reference || undefined }) }), onSuccess: () => { setR({ newExpiry: '', reference: '' }); onDone(); } });
  return (
    <>
      <Card>
        <CardHeader title={l.name} subtitle={`${l.authority}${l.licenceNo ? ` · ${l.licenceNo}` : ''} · reminder from ${formatDate(l.remindOn)}`} action={<StatusBadge status={l.state} label={LICENCE_LABEL[l.state]} />} />
        <CardBody className="space-y-3 text-sm">
          {renew.error ? <ErrorNotice error={renew.error} /> : null}
          {l.renewals.length ? (
            <ul className="space-y-1">
              {l.renewals.map((x, n) => <li key={n}>Renewed {formatDate(x.renewedAt)} by {x.renewedBy}: {formatDate(x.previousExpiry)} → {formatDate(x.newExpiry)}{x.reference ? ` (${x.reference})` : ''}</li>)}
            </ul>
          ) : <p className="text-dark-5">No renewals recorded yet.</p>}
          {canManage && l.active ? (
            <div className="space-y-2 border-t border-stroke pt-3 dark:border-dark-3">
              <div className="grid grid-cols-2 gap-3">
                <div><label className="label" htmlFor="rne">New expiry</label><input id="rne" type="date" className="input" value={r.newExpiry} onChange={(e) => setR({ ...r, newExpiry: e.target.value })} /></div>
                <div><label className="label" htmlFor="rnr">Reference</label><input id="rnr" className="input" value={r.reference} onChange={(e) => setR({ ...r, reference: e.target.value })} /></div>
              </div>
              <Button size="sm" disabled={renew.isPending || !r.newExpiry} onClick={() => renew.mutate()}>Record renewal</Button>
              <p className="text-xs text-dark-5">Attach the new certificate below first.</p>
            </div>
          ) : null}
        </CardBody>
      </Card>
      <DocumentsPanel entityType="LICENCE" entityId={l.id} title="Certificates" onChange={onDone} />
    </>
  );
}
