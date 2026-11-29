'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { HandCoins, ShieldAlert, Wallet, Receipt } from 'lucide-react';
import { api, Doctor, DoctorEligibility, DoctorPositions, DoctorStatement, modelLabel } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const KIND_LABEL: Record<string, string> = { ACCRUAL: 'Share of collection', RECOVERY: 'Advance recovered', TOP_UP: 'Guarantee top-up', DISBURSEMENT: 'Paid out' };

export default function DoctorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const year = new Date().getUTCFullYear();
  const [range, setRange] = useState({ from: `${year}-01-01`, to: new Date().toISOString().slice(0, 10) });
  const doctor = useQuery({ queryKey: ['dr-doctor', id], queryFn: () => api<Doctor>(`/doctors/${id}`) });
  const st = useQuery({ queryKey: ['dr-statement', id, range], queryFn: () => api<DoctorStatement>(`/doctors/${id}/statement?from=${range.from}&to=${range.to}`) });
  const el = useQuery({ queryKey: ['dr-elig', id], queryFn: () => api<DoctorEligibility>(`/doctors/${id}/eligibility`) });
  const pos = useQuery({ queryKey: ['dr-positions', companyId], enabled: !!companyId, queryFn: () => api<DoctorPositions>(`/doctors/positions?companyId=${companyId}`) });
  const p = pos.data?.doctors.find((x) => x.doctorId === id);
  const [adv, setAdv] = useState({ amount: '', reason: '' });
  const request = useMutation({
    mutationFn: () => api('/doctors/advances', { method: 'POST', body: JSON.stringify({ doctorId: id, ...adv }) }),
    onSuccess: () => { setAdv({ amount: '', reason: '' }); ['dr-elig', 'dr-advances', 'dr-summary'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); },
  });
  const d = doctor.data;
  const s = st.data;
  const current = d?.contracts.find((c) => c.status === 'APPROVED');
  const canAdvance = !!current && Number(current.advancePct) > 0;
  const err = doctor.error ?? st.error ?? el.error ?? request.error;

  return (
    <>
      <PageTitle title={d?.name ?? 'Doctor'} crumbs={[{ label: "Doctors' fees", href: '/doctors' }, { label: d?.code ?? '…' }]} action={current ? <StatusBadge status="PENDING" label={modelLabel(current.model)} /> : <StatusBadge status="UNCONTRACTED" label="No contract" />} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Receipt} tone="#8B5CF6" label="Earned (memo)" value={p ? formatAmount(p.earned) : '—'} hint={p ? `share of ${formatAmount(p.billed, '')} billed` : undefined} />
        <Stat icon={Wallet} tone="#BE185D" label="Payable (fund balance)" value={p ? formatAmount(p.payable) : '—'} hint={p ? `from ${formatAmount(p.collected, '')} collected` : undefined} />
        <Stat icon={HandCoins} tone="#22AD5C" label="Eligible advance" value={el.data ? formatAmount(el.data.eligible) : '—'} hint={el.data ? `limit ${formatAmount(el.data.advanceLimit, '')}` : undefined} />
        <Stat icon={ShieldAlert} tone="#F23030" label="Hospital exposure" value={p ? formatAmount(p.exposure) : '—'} hint="advances and top-ups not yet recovered" />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <div className="col-span-12 space-y-4 2xl:col-span-8 2xl:space-y-7">
          <Card>
            <CardHeader
              title="Fund statement"
              subtitle={s ? `Opening ${formatAmount(s.opening, '')} · closing ${formatAmount(s.closing, '')}` : undefined}
              action={<div className="flex gap-2"><input type="date" className="input h-9 w-auto" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} aria-label="From" /><input type="date" className="input h-9 w-auto" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} aria-label="To" /></div>}
            />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Date</TH><TH>Movement</TH><TH>Fee line</TH><TH className="text-right">Amount</TH><TH className="text-right">Balance</TH><TH /></tr></THead>
                <tbody>
                  {(s?.movements ?? []).map((m) => (
                    <TR key={m.id}>
                      <TD>{formatDate(m.date)}</TD>
                      <TD><StatusBadge status={m.kind} label={KIND_LABEL[m.kind]} /></TD>
                      <TD className="text-xs">{m.invoiceNumber ? `${m.invoiceNumber} · ${m.serviceLine}` : '—'}</TD>
                      <TD className={`text-right ${Number(m.amount) < 0 ? 'text-red' : ''}`}>{formatAmount(m.amount, '')}</TD>
                      <TD className="text-right font-medium">{formatAmount(m.balance, '')}</TD>
                      <TD className="text-right"><Link className="text-sm text-primary" href={`/journals/${m.journalId}`}>Journal</Link></TD>
                    </TR>
                  ))}
                  {!st.isLoading && !s?.movements.length && <EmptyRow cols={6}>No movements in this period.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Fee lines" subtitle="Accrual follows the cash matched to each line; advances recover from the first collections after them" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Service</TH><TH className="text-right">Billed</TH><TH className="text-right">Earned</TH><TH className="text-right">Collected</TH><TH className="text-right">Accrued</TH><TH className="text-right">Advanced</TH><TH>Status</TH></tr></THead>
                <tbody>
                  {(s?.feeLines ?? []).map((l) => (
                    <TR key={l.id}>
                      <TD><span className="font-medium text-dark dark:text-white">{l.invoiceNumber}</span><div className="text-xs">{formatDate(l.invoiceDate)}</div></TD>
                      <TD>{l.serviceLine}<div className="text-xs">{(Number(l.sharePct) * 100).toFixed(0)}%</div></TD>
                      <TD className="text-right">{formatAmount(l.billed, '')}</TD>
                      <TD className="text-right text-dark-5">{formatAmount(l.earned, '')}</TD>
                      <TD className="text-right">{formatAmount(l.collected, '')}</TD>
                      <TD className="text-right font-medium">{formatAmount(l.accrued, '')}</TD>
                      <TD className="text-right">{Number(l.advanceAllocated) ? `${formatAmount(l.advanceAllocated, '')} (${formatAmount(l.recovered, '')} back)` : '—'}</TD>
                      <TD><StatusBadge status={l.status} /></TD>
                    </TR>
                  ))}
                  {!st.isLoading && !s?.feeLines.length && <EmptyRow cols={8}>No fee lines in this period.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
        <div className="col-span-12 grid gap-4 md:grid-cols-2 2xl:col-span-4 2xl:block 2xl:space-y-7">
          <Card>
            <CardHeader title="Payments" subtitle={s ? `${formatAmount(Math.abs(Number(s.totals.disbursed)).toFixed(2), '')} paid out of the fund in the period` : undefined} />
            <CardBody className="space-y-2 text-sm">
              {(s?.payments ?? []).map((x, i) => (
                <div key={i} className="flex items-center justify-between gap-2">
                  <span><StatusBadge status={x.kind === 'SETTLEMENT' ? 'PAID' : x.kind} label={x.kind === 'SETTLEMENT' ? 'Settlement' : 'Advance'} /> <span className="ml-1 text-xs">{x.date ? formatDate(x.date) : ''} · {x.reference}</span></span>
                  <span className="text-right"><span className="font-medium text-dark dark:text-white">{formatAmount(x.net, '')}</span><span className="block text-xs">WHT {formatAmount(x.withholding, '')}</span></span>
                </div>
              ))}
              {!s?.payments.length && <p>No payments in this period.</p>}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Request an advance" subtitle={canAdvance ? 'Within the approved limit and what uncollected lines support' : 'This doctor’s contract does not allow pre-collection advances'} />
            <CardBody className="space-y-3 text-sm">
              {el.data && (
                <dl className="space-y-1.5">
                  <div className="flex justify-between"><dt>Line capacity</dt><dd className="text-dark dark:text-white">{formatAmount(el.data.lineCapacity, '')}</dd></div>
                  <div className="flex justify-between"><dt>Approved limit</dt><dd className="text-dark dark:text-white">{formatAmount(el.data.advanceLimit, '')}</dd></div>
                  <div className="flex justify-between"><dt>Outstanding</dt><dd className="text-dark dark:text-white">{formatAmount(el.data.outstanding, '')}</dd></div>
                  <div className="flex justify-between"><dt>Approved, unpaid</dt><dd className="text-dark dark:text-white">{formatAmount(el.data.pendingApproved, '')}</dd></div>
                  <div className="flex justify-between border-t border-stroke pt-1.5 font-semibold dark:border-stroke-dark"><dt>Eligible now</dt><dd className="text-dark dark:text-white">{formatAmount(el.data.eligible)}</dd></div>
                </dl>
              )}
              {canAdvance && (
                <>
                  <div className="flex gap-2">
                    <input className="input w-36" placeholder="Amount" value={adv.amount} onChange={(e) => setAdv({ ...adv, amount: e.target.value })} aria-label="Advance amount" />
                    <input className="input" placeholder="Reason" value={adv.reason} onChange={(e) => setAdv({ ...adv, reason: e.target.value })} aria-label="Advance reason" />
                  </div>
                  <Button className="w-full" disabled={!adv.amount || adv.reason.length < 3 || request.isPending} onClick={() => request.mutate()}>Request advance</Button>
                </>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Contract history" />
            <CardBody className="space-y-2 text-sm">
              {(d?.contracts ?? []).map((c) => (
                <div key={c.id} className="flex items-center justify-between gap-2">
                  <span><span className="font-medium text-dark dark:text-white">{modelLabel(c.model)}</span><span className="block text-xs">{formatDate(c.effectiveFrom)} – {c.effectiveTo ? formatDate(c.effectiveTo) : 'open'}</span></span>
                  <StatusBadge status={c.status} />
                </div>
              ))}
              {d && <p className="pt-1 text-xs">Withholding {(Number(d.withholdingRate) * 100).toFixed(0)}% · payee {d.payeeAccountMasked ?? 'not set'}</p>}
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
