'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api, DataRequestDetail, DataRequestRow, downloadFile, PrivacyInventory, REQUEST_KIND_LABEL, SUBJECT_LABEL, SubjectType } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const today = () => new Date().toISOString().slice(0, 10);
const REF_HINT: Record<SubjectType, string> = { PATIENT: 'CliniTrack patient reference', EMPLOYEE: 'PeopleTrack employee reference', DOCTOR: 'Doctor code' };
const ACTION_LABEL: Record<string, string> = { DP_REQUEST_RECEIVED: 'Received', DP_REQUEST_EXPORTED: 'Data exported', DP_REQUEST_FULFILLED: 'Fulfilled', DP_REQUEST_REJECTED: 'Refused' };

export default function DataRequests() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const list = useQuery({ queryKey: ['dp-requests', companyId], enabled, queryFn: () => api<DataRequestRow[]>(`/privacy/requests?companyId=${companyId}`) });
  const inv = useQuery({ queryKey: ['dp-inventory'], queryFn: () => api<PrivacyInventory>('/privacy/inventory') });
  const [selected, setSelected] = useState<string | null>(null);
  const sel = selected ?? list.data?.find((r) => r.status === 'OPEN')?.id ?? list.data?.[0]?.id ?? null;
  const detail = useQuery({ queryKey: ['dp-request', sel], enabled: !!sel, queryFn: () => api<DataRequestDetail>(`/privacy/requests/${sel}`) });
  const [f, setF] = useState({ subjectType: 'PATIENT' as SubjectType, subjectRef: '', kind: 'ACCESS', receivedOn: today(), channel: '', details: '' });
  const [close, setClose] = useState({ outcome: 'FULFILLED', note: '' });
  const refresh = () => ['dp-requests', 'dp-request'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({ mutationFn: () => api<DataRequestRow>('/privacy/requests', { method: 'POST', body: JSON.stringify({ companyId, ...f, channel: f.channel || undefined, details: f.details || undefined }) }), onSuccess: (r) => { setSelected(r.id); setF({ ...f, subjectRef: '', channel: '', details: '' }); refresh(); } });
  const exp = useMutation({ mutationFn: (format: 'json' | 'xlsx') => downloadFile(`/privacy/requests/${sel}/export?format=${format}`, `data-request.${format}`), onSuccess: refresh });
  const done = useMutation({ mutationFn: () => api(`/privacy/requests/${sel}/close`, { method: 'POST', body: JSON.stringify(close) }), onSuccess: () => { setClose({ outcome: 'FULFILLED', note: '' }); refresh(); } });
  const d = detail.data;
  const err = list.error ?? detail.error ?? create.error ?? exp.error ?? done.error;
  const due = (r: DataRequestRow) => (r.status !== 'OPEN' ? formatDate(r.dueOn) : r.overdue ? `${-r.daysLeft} days late` : r.daysLeft === 0 ? 'today' : `in ${r.daysLeft} days`);

  return (
    <>
      <PageTitle title="Data subject requests" crumbs={[{ label: 'Data protection' }, { label: 'Data requests' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Requests" subtitle={`Requests to see, correct, erase or stop using personal data. Response due in ${inv.data?.requestDueDays.ACCESS ?? 7} days for access and ${inv.data?.requestDueDays.ERASURE ?? 14} for the rest.`} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Person</TH><TH>Request</TH><TH>Received</TH><TH>Due</TH><TH>Status</TH></tr></THead>
              <tbody>
                {(list.data ?? []).map((r) => (
                  <TR key={r.id} className={`cursor-pointer ${sel === r.id ? 'bg-primary/[0.06] dark:bg-white/5' : 'hover:bg-gray-1 dark:hover:bg-white/[0.02]'}`} onClick={() => setSelected(r.id)}>
                    <TD className="font-medium">{r.subjectRef}<div className="text-xs font-normal">{SUBJECT_LABEL[r.subjectType]}</div></TD>
                    <TD>{REQUEST_KIND_LABEL[r.kind]}{r.channel && <div className="text-xs">{r.channel}</div>}</TD>
                    <TD>{formatDate(r.receivedOn)}</TD>
                    <TD className={r.overdue ? 'font-medium text-red' : ''}>{due(r)}</TD>
                    <TD><StatusBadge status={r.overdue ? 'OVERDUE' : r.status} label={r.overdue ? 'Overdue' : r.status === 'REJECTED' ? 'Refused' : undefined} /></TD>
                  </TR>
                ))}
                {!list.isLoading && !list.data?.length && <EmptyRow cols={5}>No requests yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Log a request" />
          <CardBody className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">About a</label><select className="input" value={f.subjectType} onChange={(e) => setF({ ...f, subjectType: e.target.value as SubjectType })}><option value="PATIENT">Patient</option><option value="EMPLOYEE">Employee</option><option value="DOCTOR">Doctor</option></select></div>
              <div><label className="label">Request</label><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(REQUEST_KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
            </div>
            <div><label className="label">{REF_HINT[f.subjectType]}</label><input className="input" value={f.subjectRef} onChange={(e) => setF({ ...f, subjectRef: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label">Received</label><input type="date" className="input" max={today()} value={f.receivedOn} onChange={(e) => setF({ ...f, receivedOn: e.target.value })} /></div>
              <div><label className="label">How</label><input className="input" placeholder="Email, letter…" value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })} /></div>
            </div>
            <p className="text-xs">Names and ID numbers are held in CliniTrack and PeopleTrack. Confirm who the person is there, then search FinTrack by their reference.</p>
            <Button className="w-full" disabled={create.isPending || !enabled || !f.subjectRef.trim()} onClick={() => create.mutate()}>Log request</Button>
          </CardBody>
        </Card>

        {d && (
          <Card className="col-span-12">
            <CardHeader title={`${REQUEST_KIND_LABEL[d.kind]} request · ${SUBJECT_LABEL[d.subjectType]} ${d.subjectRef}`} subtitle={`Received ${formatDate(d.receivedOn)}${d.channel ? ` by ${d.channel.toLowerCase()}` : ''}, due ${formatDate(d.dueOn)}. Logged by ${d.createdByName ?? 'unknown'}.`} action={<StatusBadge status={d.overdue ? 'OVERDUE' : d.status} label={d.overdue ? 'Overdue' : d.status === 'REJECTED' ? 'Refused' : undefined} />} />
            <CardBody className="grid gap-6 border-t border-stroke lg:grid-cols-3 dark:border-stroke-dark">
              <div>
                <p className="mb-2 font-medium text-dark dark:text-white">What FinTrack holds</p>
                <div className="space-y-1.5 text-sm">{d.found.map((s) => <div key={s.name} className="flex justify-between"><span>{s.name}</span><span className="font-medium text-dark dark:text-white">{s.records}</span></div>)}</div>
                {d.status === 'OPEN' && <div className="mt-4 flex gap-2"><Button size="sm" variant="outline" disabled={exp.isPending} onClick={() => exp.mutate('xlsx')}><Download size={15} />Excel</Button><Button size="sm" variant="outline" disabled={exp.isPending} onClick={() => exp.mutate('json')}><Download size={15} />JSON</Button></div>}
                <p className="mt-2 text-xs">{d.exportedAt ? `Last exported ${new Date(d.exportedAt).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}. Each export is in the access log.` : 'Payment details are shown masked; nothing is decrypted.'}</p>
              </div>
              <div>
                <p className="mb-2 font-medium text-dark dark:text-white">History</p>
                <div className="space-y-1.5 text-sm">{d.history.map((h, i) => <div key={i} className="flex justify-between gap-3"><span>{ACTION_LABEL[h.action] ?? h.action}<span className="block text-xs">{h.actorName}</span></span><span className="text-xs">{new Date(h.occurredAt).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}</span></div>)}</div>
                {d.responseNote && <p className="mt-3 text-sm"><span className="font-medium text-dark dark:text-white">Response: </span>{d.responseNote}</p>}
              </div>
              {d.status === 'OPEN' && (
                <div className="space-y-3">
                  <p className="font-medium text-dark dark:text-white">Close the request</p>
                  <select className="input" value={close.outcome} onChange={(e) => setClose({ ...close, outcome: e.target.value })}><option value="FULFILLED">Fulfilled</option><option value="REJECTED">Refused</option></select>
                  <textarea className="input min-h-[84px]" placeholder={close.outcome === 'REJECTED' ? 'Legal ground, e.g. financial records kept 7 years under the Tax Procedures Act' : 'What was sent, how and when'} value={close.note} onChange={(e) => setClose({ ...close, note: e.target.value })} />
                  {d.kind === 'ACCESS' && close.outcome === 'FULFILLED' && !d.exportedAt && <p className="text-xs text-amber">Export the data first.</p>}
                  <Button disabled={done.isPending || close.note.length < 10 || (d.kind === 'ACCESS' && close.outcome === 'FULFILLED' && !d.exportedAt)} onClick={() => done.mutate()}>Close request</Button>
                </div>
              )}
            </CardBody>
          </Card>
        )}
      </div>
    </>
  );
}
