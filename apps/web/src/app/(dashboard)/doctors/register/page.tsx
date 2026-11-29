'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, Doctor, DoctorContract, DoctorFeeLineRow, DoctorFeeModel, DoctorPositions, FEE_MODELS, modelLabel } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const pct = (v: string | null | undefined) => (v === null || v === undefined ? '—' : `${(Number(v) * 100).toFixed(Number(v) * 100 % 1 ? 1 : 0)}%`);
const terms = (c: DoctorContract) => {
  const parts = [`doctor ${pct(c.sharePct)}`];
  if (Number(c.advancePct)) parts.push(`advance ${pct(c.advancePct)}`);
  if (c.guaranteeUnit) parts.push(`min ${formatAmount(c.guaranteeRate, '')} / ${c.guaranteeUnit.toLowerCase()}`);
  if (c.rates.length) parts.push(c.rates.map((r) => `${r.serviceLine} ${pct(r.sharePct)}`).join(', '));
  return parts.join(' · ');
};
const blankContract = { doctorId: '', model: 'REVENUE_SHARE' as DoctorFeeModel, effectiveFrom: `${new Date().getUTCFullYear()}-01-01`, effectiveTo: '', sharePct: '0.7', retentionPct: '0.3', advancePct: '0.5', guaranteeUnit: 'SESSION', guaranteeRate: '', labShare: '' };

export default function DoctorsRegister() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const doctors = useQuery({ queryKey: ['dr-doctors', companyId], enabled, queryFn: () => api<Doctor[]>(`/doctors?companyId=${companyId}`) });
  const pos = useQuery({ queryKey: ['dr-positions', companyId], enabled, queryFn: () => api<DoctorPositions>(`/doctors/positions?companyId=${companyId}`) });
  const unc = useQuery({ queryKey: ['dr-unc', companyId], enabled, queryFn: () => api<DoctorFeeLineRow[]>(`/doctors/fee-lines?companyId=${companyId}&status=UNCONTRACTED`) });
  const refresh = () => ['dr-doctors', 'dr-positions', 'dr-unc', 'dr-summary'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const [doc, setDoc] = useState({ code: '', name: '', specialty: '', withholdingRate: '0.05', payeeMethod: 'BANK_TRANSFER', payeeAccount: '' });
  const [c, setC] = useState(blankContract);
  const [lim, setLim] = useState({ doctorId: '', advanceLimit: '', reason: '' });

  const addDoctor = useMutation({
    mutationFn: () => api('/doctors', { method: 'POST', body: JSON.stringify({ companyId, ...doc, specialty: doc.specialty || undefined, payeeAccount: doc.payeeAccount || undefined }) }),
    onSuccess: () => { setDoc({ ...doc, code: '', name: '', specialty: '', payeeAccount: '' }); refresh(); },
  });
  const addContract = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = { doctorId: c.doctorId, model: c.model, effectiveFrom: c.effectiveFrom, effectiveTo: c.effectiveTo || undefined };
      if (c.model === 'RETENTION_ADVANCE') Object.assign(body, { retentionPct: c.retentionPct, advancePct: c.advancePct });
      if (['REVENUE_SHARE', 'GUARANTEED_MINIMUM', 'HYBRID_ADVANCE'].includes(c.model)) body.sharePct = c.sharePct;
      if (c.model === 'HYBRID_ADVANCE') body.advancePct = c.advancePct;
      if (c.model === 'GUARANTEED_MINIMUM') Object.assign(body, { guaranteeUnit: c.guaranteeUnit, guaranteeRate: c.guaranteeRate });
      if (c.labShare && c.model !== 'FULL_COLLECTED') body.rates = [{ serviceLine: 'LAB', sharePct: c.labShare }];
      return api('/doctors/contracts', { method: 'POST', body: JSON.stringify(body) });
    },
    onSuccess: () => { setC({ ...blankContract, doctorId: c.doctorId }); refresh(); },
  });
  const act = useMutation({ mutationFn: ({ id, path }: { id: string; path: string }) => api(`/doctors/contracts/${id}/${path}`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const setLimit = useMutation({ mutationFn: () => api(`/doctors/${lim.doctorId}/advance-limit`, { method: 'POST', body: JSON.stringify({ advanceLimit: lim.advanceLimit, reason: lim.reason }) }), onSuccess: () => { setLim({ doctorId: '', advanceLimit: '', reason: '' }); refresh(); } });
  const err = doctors.error ?? pos.error ?? addDoctor.error ?? addContract.error ?? act.error ?? setLimit.error;
  const model = FEE_MODELS.find((m) => m[0] === c.model)!;

  return (
    <>
      <PageTitle title="Doctors & contracts" crumbs={[{ label: "Doctors' fees", href: '/doctors' }, { label: 'Doctors & contracts' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <div className="col-span-12 space-y-4 2xl:col-span-8 2xl:space-y-7">
          <Card>
            <CardHeader title="Doctors" subtitle="Contracts are effective-dated; approved contracts of one doctor never overlap" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Doctor</TH><TH>Contract</TH><TH className="text-right">Advance limit</TH><TH className="text-right">WHT</TH><TH>Payee</TH></tr></THead>
                <tbody>
                  {(doctors.data ?? []).map((d) => (
                    <TR key={d.id}>
                      <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/doctors/${d.id}`}>{d.name}</Link><div className="text-xs">{d.code}{d.specialty ? ` · ${d.specialty}` : ''}</div></TD>
                      <TD className="whitespace-normal">
                        {d.contracts.map((k) => (
                          <div key={k.id} className="mb-1.5 flex flex-wrap items-center gap-1.5 last:mb-0">
                            <StatusBadge status={k.status} />
                            <span className="font-medium text-dark dark:text-white">{modelLabel(k.model)}</span>
                            <span className="text-xs">{formatDate(k.effectiveFrom)} – {k.effectiveTo ? formatDate(k.effectiveTo) : 'open'} · {terms(k)}</span>
                            {k.status === 'DRAFT' && (
                              <span className="flex w-full gap-1.5">
                                <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ id: k.id, path: 'approve' })} title="A different person from the preparer">Approve</Button>
                                <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ id: k.id, path: 'cancel' })}>Cancel</Button>
                              </span>
                            )}
                          </div>
                        ))}
                        {!d.contracts.length && <StatusBadge status="UNCONTRACTED" label="No contract" />}
                      </TD>
                      <TD className="text-right">{Number(d.advanceLimit) ? formatAmount(d.advanceLimit, '') : '—'}</TD>
                      <TD className="text-right">{pct(d.withholdingRate)}</TD>
                      <TD className="text-xs">{d.payeeAccountMasked ? `${d.payeeMethod === 'MPESA' ? 'M-PESA' : 'Bank'} ${d.payeeAccountMasked}` : '—'}</TD>
                    </TR>
                  ))}
                  {!doctors.isLoading && !doctors.data?.length && <EmptyRow cols={5}>No doctors yet. Register one on the right.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Fee lines without a contract" subtitle="Nothing accrues until the doctor is registered and a contract covering the service date is approved" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Doctor ref</TH><TH>Invoice</TH><TH>Date</TH><TH>Service</TH><TH className="text-right">Billed</TH><TH className="text-right">Collected</TH><TH>Issue</TH></tr></THead>
                <tbody>
                  {(unc.data ?? []).slice(0, 50).map((l) => (
                    <TR key={l.id}>
                      <TD className="font-medium">{l.doctorRef}</TD>
                      <TD>{l.invoiceNumber}</TD>
                      <TD>{formatDate(l.invoiceDate)}</TD>
                      <TD>{l.serviceLine}</TD>
                      <TD className="text-right">{formatAmount(l.billed, '')}</TD>
                      <TD className="text-right">{formatAmount(l.collected, '')}</TD>
                      <TD>{pos.data?.uncontracted.find((u) => u.doctorRef === l.doctorRef)?.knownDoctor ? <StatusBadge status="EXCEPTION" label="No contract for date" /> : <StatusBadge status="DISPUTED" label="Unknown doctor" />}</TD>
                    </TR>
                  ))}
                  {!unc.isLoading && !unc.data?.length && <EmptyRow cols={7}>Every fee line is under an approved contract.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>

        <div className="col-span-12 grid gap-4 md:grid-cols-2 2xl:col-span-4 2xl:block 2xl:space-y-7">
          <Card>
            <CardHeader title="Draft a contract" subtitle={model[2]} />
            <CardBody className="space-y-3">
              <select className="input" value={c.doctorId} onChange={(e) => setC({ ...c, doctorId: e.target.value })} aria-label="Doctor">
                <option value="">Choose a doctor…</option>
                {doctors.data?.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.code})</option>)}
              </select>
              <select className="input" value={c.model} onChange={(e) => setC({ ...c, model: e.target.value as DoctorFeeModel })} aria-label="Fee model">
                {FEE_MODELS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </select>
              <div className="flex gap-2">
                <label className="flex-1 text-xs">From<input type="date" className="input mt-1" value={c.effectiveFrom} onChange={(e) => setC({ ...c, effectiveFrom: e.target.value })} /></label>
                <label className="flex-1 text-xs">To (optional)<input type="date" className="input mt-1" value={c.effectiveTo} onChange={(e) => setC({ ...c, effectiveTo: e.target.value })} /></label>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {c.model === 'RETENTION_ADVANCE' && <label className="text-xs">Hospital retention<input className="input mt-1" value={c.retentionPct} onChange={(e) => setC({ ...c, retentionPct: e.target.value })} placeholder="0.30" /></label>}
                {['REVENUE_SHARE', 'GUARANTEED_MINIMUM', 'HYBRID_ADVANCE'].includes(c.model) && <label className="text-xs">Doctor share<input className="input mt-1" value={c.sharePct} onChange={(e) => setC({ ...c, sharePct: e.target.value })} placeholder="0.70" /></label>}
                {['RETENTION_ADVANCE', 'HYBRID_ADVANCE'].includes(c.model) && <label className="text-xs">Advance % of earned<input className="input mt-1" value={c.advancePct} onChange={(e) => setC({ ...c, advancePct: e.target.value })} placeholder="0.50" /></label>}
                {c.model === 'GUARANTEED_MINIMUM' && (
                  <>
                    <label className="text-xs">Unit<select className="input mt-1" value={c.guaranteeUnit} onChange={(e) => setC({ ...c, guaranteeUnit: e.target.value })}><option value="SESSION">Session (day)</option><option value="PROCEDURE">Procedure</option></select></label>
                    <label className="text-xs">Minimum per unit<input className="input mt-1" value={c.guaranteeRate} onChange={(e) => setC({ ...c, guaranteeRate: e.target.value })} placeholder="5000.00" /></label>
                  </>
                )}
                {c.model !== 'FULL_COLLECTED' && <label className="text-xs">Lab share (fee schedule)<input className="input mt-1" value={c.labShare} onChange={(e) => setC({ ...c, labShare: e.target.value })} placeholder="optional" /></label>}
              </div>
              <Button className="w-full" disabled={!c.doctorId || addContract.isPending} onClick={() => addContract.mutate()}>Save draft for approval</Button>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Register a doctor" subtitle="Code must match the CliniTrack doctor_ref" />
            <CardBody className="space-y-3">
              <div className="flex gap-2">
                <input className="input w-32" placeholder="DR-0042" value={doc.code} onChange={(e) => setDoc({ ...doc, code: e.target.value })} aria-label="Doctor code" />
                <input className="input" placeholder="Full name" value={doc.name} onChange={(e) => setDoc({ ...doc, name: e.target.value })} aria-label="Name" />
              </div>
              <div className="flex gap-2">
                <input className="input" placeholder="Specialty" value={doc.specialty} onChange={(e) => setDoc({ ...doc, specialty: e.target.value })} aria-label="Specialty" />
                <input className="input w-24" value={doc.withholdingRate} onChange={(e) => setDoc({ ...doc, withholdingRate: e.target.value })} aria-label="Withholding rate" title="Withholding tax rate" />
              </div>
              <div className="flex gap-2">
                <select className="input w-36" value={doc.payeeMethod} onChange={(e) => setDoc({ ...doc, payeeMethod: e.target.value })} aria-label="Payee method"><option value="BANK_TRANSFER">Bank</option><option value="MPESA">M-PESA</option></select>
                <input className="input" placeholder="Account / phone (encrypted)" value={doc.payeeAccount} onChange={(e) => setDoc({ ...doc, payeeAccount: e.target.value })} aria-label="Payee account" />
              </div>
              <Button className="w-full" variant="outline" disabled={!doc.code || !doc.name || addDoctor.isPending} onClick={() => addDoctor.mutate()}>Save doctor</Button>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Approve an advance limit" subtitle="Caps outstanding pre-collection advances (checker only)" />
            <CardBody className="space-y-3">
              <select className="input" value={lim.doctorId} onChange={(e) => setLim({ ...lim, doctorId: e.target.value })} aria-label="Doctor for limit">
                <option value="">Choose a doctor…</option>
                {doctors.data?.filter((d) => d.contracts.some((k) => k.status === 'APPROVED' && Number(k.advancePct) > 0)).map((d) => <option key={d.id} value={d.id}>{d.name} (now {formatAmount(d.advanceLimit, '')})</option>)}
              </select>
              <div className="flex gap-2">
                <input className="input w-36" placeholder="Limit" value={lim.advanceLimit} onChange={(e) => setLim({ ...lim, advanceLimit: e.target.value })} aria-label="Advance limit" />
                <input className="input" placeholder="Approval reference" value={lim.reason} onChange={(e) => setLim({ ...lim, reason: e.target.value })} aria-label="Reason" />
              </div>
              <Button className="w-full" variant="outline" disabled={!lim.doctorId || !lim.advanceLimit || lim.reason.length < 3 || setLimit.isPending} onClick={() => setLimit.mutate()}>Approve limit</Button>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
