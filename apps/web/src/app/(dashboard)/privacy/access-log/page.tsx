'use client';

import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { AccessLogResult, api, SUBJECT_LABEL } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePage } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

const ACTION_LABEL: Record<string, string> = { VIEW: 'Viewed', EXPORT: 'Exported', DECRYPT: 'Decrypted' };
const RESOURCE_LABEL: [RegExp, string][] = [
  [/^ar\.statement/, 'Debtor statement'], [/^ar\.open_items/, 'Open items'], [/^ar\.invoices/, 'Invoice list'],
  [/^payroll\.batch/, 'Payroll batch detail'], [/^payroll\.pay_run/, 'Pay run payment file'],
  [/^doctors\.statement/, 'Doctor statement'], [/^doctors\.payee/, 'Doctor payment details'],
  [/^reports\./, 'Report pack'], [/^privacy\.request/, 'Data request export'],
];
const resource = (r: string) => RESOURCE_LABEL.find(([re]) => re.test(r))?.[1] ?? r;
const n = (x: number, w: string) => `${x.toLocaleString()} ${w}${x === 1 ? '' : 's'}`;
const when = (iso: string) => new Date(iso).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });

export default function AccessLogPage() {
  const { companyId } = useCompany();
  const [f, setF] = useState({ subjectType: '', subjectRef: '', action: '', from: '', to: '' });
  const list = usePage();
  const filter = (patch: Partial<typeof f>) => { setF({ ...f, ...patch }); list.reset(); };
  const qs = new URLSearchParams(Object.entries({ companyId: companyId ?? '', ...f }).filter(([, v]) => v)).toString();
  const q = useQuery({ queryKey: ['access-log', qs, list.query], enabled: !!companyId, queryFn: () => api<AccessLogResult>(`/privacy/access-log?${qs}&${list.query}`), placeholderData: keepPreviousData });

  return (
    <>
      <PageTitle title="Access log" crumbs={[{ label: 'Data protection' }, { label: 'Access log' }]} action={
        <div className="flex flex-wrap items-center gap-2">
          <select className="input w-auto" value={f.subjectType} onChange={(e) => filter({ subjectType: e.target.value })} aria-label="About"><option value="">Everyone</option><option value="PATIENT">Patients</option><option value="EMPLOYEE">Employees</option><option value="DOCTOR">Doctors</option></select>
          <input className="input w-40" placeholder="Reference" value={f.subjectRef} onChange={(e) => filter({ subjectRef: e.target.value.trim() })} aria-label="Reference" />
          <select className="input w-auto" value={f.action} onChange={(e) => filter({ action: e.target.value })} aria-label="Action"><option value="">Any action</option><option value="VIEW">Viewed</option><option value="EXPORT">Exported</option><option value="DECRYPT">Decrypted</option></select>
          <input type="date" className="input w-auto" value={f.from} onChange={(e) => filter({ from: e.target.value })} aria-label="From" />
          <input type="date" className="input w-auto" value={f.to} onChange={(e) => filter({ to: e.target.value })} aria-label="To" />
        </div>
      } />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Who looked at personal data" subtitle="Every view of a patient statement, payroll batch or doctor statement, every decryption of payment details and every export. The log cannot be edited." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>When</TH><TH>Who</TH><TH>Did</TH><TH>About</TH><TH>What</TH><TH className="text-right">Records</TH></tr></THead>
              <tbody>
                {(q.data?.entries ?? []).map((e) => (
                  <TR key={e.seq}>
                    <TD className="text-xs">{when(e.occurredAt)}</TD>
                    <TD className="font-medium">{e.actorName ?? e.actorId.slice(0, 8)}</TD>
                    <TD><StatusBadge status={e.action} label={ACTION_LABEL[e.action]} /></TD>
                    <TD>{SUBJECT_LABEL[e.subjectType]}<div className="text-xs">{e.subjectRef ?? 'several'}</div></TD>
                    <TD className="max-w-[220px] whitespace-normal text-sm">{resource(e.resource)}{e.purpose && <div className="text-xs">{e.purpose}</div>}</TD>
                    <TD className="text-right">{e.recordCount}</TD>
                  </TR>
                ))}
                {!q.isLoading && !q.data?.entries.length && <EmptyRow cols={6}>Nothing logged for this filter.</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...list.pager} total={q.data?.total ?? 0} noun={['entry', 'entries']} />
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-4">
          <CardHeader title="Last 30 days by person" subtitle="Unusual volumes are worth a question" />
          <CardBody className="space-y-2.5 text-sm">
            {(q.data?.last30Days ?? []).map((r) => (
              <div key={`${r.actorId}-${r.action}`} className="flex justify-between gap-3"><span>{r.actorName ?? r.actorId.slice(0, 8)} <span className="text-xs">· {ACTION_LABEL[r.action]?.toLowerCase()}</span></span><span className="text-right font-medium text-dark dark:text-white">{n(r.records, 'record')}<span className="block text-xs font-normal">{r.accesses === 1 ? 'once' : `${r.accesses} times`}</span></span></div>
            ))}
            {!q.isLoading && !q.data?.last30Days.length && <p>No access in the last 30 days.</p>}
          </CardBody>
        </Card>
      </div>
    </>
  );
}
