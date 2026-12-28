'use client';

import Link from 'next/link';
import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { DOMAIN_LABEL, FINDING_CATEGORY_LABEL } from '@fintrack/shared';
import { api, FindingList } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { confidence, monthName, RISK_LABEL, STATUS_LABEL, statusTone } from '@/components/intelligence/shared';
import { formatAmount } from '@/lib/utils';

const START = { status: 'ACTIVE', risk: '', domain: '', category: '', assignedTo: '', search: '' };

export default function FindingsPage() {
  const { companyId } = useCompany();
  const [f, setF] = useState(START);
  const [page, setPage] = useState(1);
  const set = (k: keyof typeof START) => (e: { target: { value: string } }) => { setF({ ...f, [k]: e.target.value }); setPage(1); };
  const query = new URLSearchParams([['companyId', companyId ?? ''], ['page', String(page)], ...Object.entries(f).filter(([, v]) => v)]).toString();
  const q = useQuery({ queryKey: ['findings', query], enabled: !!companyId, queryFn: () => api<FindingList>(`/intelligence/findings?${query}`), placeholderData: keepPreviousData });
  const d = q.data;
  const pages = d ? Math.max(1, Math.ceil(d.total / d.pageSize)) : 1;
  const select = (k: keyof typeof START, label: string, options: Record<string, string>, all: string | null) => (
    <select className="input w-auto" aria-label={label} value={f[k]} onChange={set(k)}>{all !== null && <option value="">{all}</option>}{Object.entries(options).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
  );
  return (
    <>
      <PageTitle title="Findings" crumbs={[{ label: 'Finance intelligence', href: '/intelligence' }, { label: 'Findings' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <CardHeader title="What the analysis found" subtitle="A finding is a reason to look, not proof that something is wrong. You see findings about records you may read." />
        <CardBody className="flex flex-wrap gap-3 pb-2">
          <input className="input w-full sm:w-64" aria-label="Search" placeholder="Number, title or reference" value={f.search} onChange={set('search')} />
          {select('status', 'Status', { ACTIVE: 'Not closed', ...STATUS_LABEL }, 'Every status')}
          {select('risk', 'Risk', RISK_LABEL, 'Every risk')}
          {select('domain', 'Area', DOMAIN_LABEL, 'Every area')}
          {select('category', 'Category', FINDING_CATEGORY_LABEL, 'Every category')}
          {select('assignedTo', 'Officer', { me: 'Assigned to me', none: 'Not assigned' }, 'Any officer')}
        </CardBody>
        <Table>
          <THead><tr><TH>Finding</TH><TH>Period</TH><TH>Department or cost centre</TH><TH>Account</TH><TH className="text-right">Exposure</TH><TH>Risk</TH><TH>Officer</TH><TH>Status</TH></tr></THead>
          <tbody>
            {d?.rows.map((r) => (
              <TR key={r.id}>
                <TD className="min-w-[260px] max-w-[400px] whitespace-normal"><Link className="font-medium text-primary hover:underline dark:text-primary-light" href={`/intelligence/findings/${r.id}`}>{r.title}</Link><div className="text-xs text-dark-5 dark:text-dark-6">{r.findingNo} · {FINDING_CATEGORY_LABEL[r.category]}{r.party ? ` · ${r.party}` : ''} · confidence {confidence(r.confidence)}{r.stillDetected ? '' : ' · no longer seen'}</div></TD>
                <TD>{monthName(r.period)}</TD>
                <TD className="whitespace-normal">{r.costCentre ?? r.department ?? r.facility ?? 'Whole company'}</TD>
                <TD className="whitespace-normal">{r.account ?? '—'}</TD>
                <TD className="text-right">{formatAmount(r.exposure, r.currency)}</TD>
                <TD><StatusBadge status={r.risk} label={RISK_LABEL[r.risk]} /></TD>
                <TD>{r.assignedTo?.name ?? '—'}</TD>
                <TD><StatusBadge status={statusTone(r.status)} label={STATUS_LABEL[r.status]} /></TD>
              </TR>
            ))}
            {!d?.rows.length && <EmptyRow cols={8}>{q.isLoading ? 'Loading…' : 'No findings match.'}</EmptyRow>}
          </tbody>
        </Table>
        {d && (
          <div className="flex items-center justify-between gap-3 px-6 py-4 text-sm text-dark-5 dark:text-dark-6">
            <span>{d.total} {d.total === 1 ? 'finding' : 'findings'}</span>
            {pages > 1 && <div className="flex items-center gap-2"><Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button><span>Page {page} of {pages}</span><Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button></div>}
          </div>
        )}
      </Card>
    </>
  );
}
