'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, TariffServiceList } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ImportCard } from '@/components/tariff/import-card';
import { SERVICE_CATEGORY_LABEL, SOURCE_LABEL } from '@/components/tariff/labels';
import { formatAmount, formatDate } from '@/lib/utils';

export default function ChargemasterPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const q = useQuery({
    queryKey: ['tariff-services', companyId, search, category],
    enabled: !!companyId,
    queryFn: () => api<TariffServiceList>(`/tariff/services?companyId=${companyId}${search ? `&search=${encodeURIComponent(search)}` : ''}${category ? `&category=${category}` : ''}`),
  });
  const d = q.data;
  const priced = d?.services.filter((s) => s.active && s.priced).length ?? 0;
  const active = d?.services.filter((s) => s.active).length ?? 0;
  const paged = usePagedRows(d?.services, `${category} ${search}`);
  return (
    <>
      <PageTitle title="Chargemaster and tariff" crumbs={[{ label: 'Tariff' }, { label: 'Chargemaster' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <Card>
        <CardHeader
          title="Services"
          subtitle={`${priced} of ${active} active services have an approved price in force. Services and prices follow CliniTrack's price list. To change a price from here, raise a price change; it goes to CliniTrack once the Tariff Committee approves it.`}
          action={<Link href="/tariff/changes" className="text-sm font-medium text-primary">Price changes</Link>}
        />
        <div className="mt-4 flex flex-wrap gap-3">
          <input className="input max-w-xs" placeholder="Search code or name" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search services" />
          <select className="input max-w-xs" value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Category">
            <option value="">All categories</option>
            {Object.entries(SERVICE_CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </div>
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Service</TH><TH>Category</TH><TH>Department</TH><TH className="text-right">Cash price today</TH><TH>Prices</TH><TH>Next change</TH><TH>Source</TH></tr></THead>
            <tbody>
              {paged.rows.map((s) => (
                <TR key={s.id} data-testid={`service-${s.code}`} className={s.active ? '' : 'opacity-60'}>
                  <TD className="font-medium text-dark dark:text-white"><Link href={`/tariff/services/${s.id}`} className="hover:text-primary">{s.code}</Link><div className="text-xs font-normal text-dark-5">{s.name}</div></TD>
                  <TD>{SERVICE_CATEGORY_LABEL[s.category as keyof typeof SERVICE_CATEGORY_LABEL] ?? s.category}</TD>
                  <TD>{s.departmentCode ?? '—'}</TD>
                  <TD className="text-right">{s.cashPrice ? formatAmount(s.cashPrice, d?.currency) : '—'}</TD>
                  <TD>{s.active ? (s.priced ? `${s.priceCount} in force` : <StatusBadge status="NO_TARIFF" label="No approved price" />) : <StatusBadge status="INACTIVE" label="Inactive" />}</TD>
                  <TD className="whitespace-nowrap">{s.next ? <>{s.next.unitPrice ? formatAmount(s.next.unitPrice, d?.currency) : 'Ends'}<div className="text-xs text-dark-5">from {formatDate(s.next.effectiveFrom)}{s.next.payer ? ` · ${s.next.payer.code}` : ''}</div></> : '—'}</TD>
                  <TD>{SOURCE_LABEL[s.source] ?? s.source}</TD>
                </TR>
              ))}
              {!d?.services.length && <EmptyRow cols={7}>{q.isLoading ? 'Loading…' : 'No services yet. They arrive from CliniTrack, or import the chargemaster below.'}</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['service', 'services']} />
        </div>
      </Card>
      {d?.canManage ? <ImportCard kind="SERVICES" title="Import the chargemaster" help="CSV or Excel with columns code, name, category, department_code, active and components (packages only, as CODE:quantity separated by semicolons). Every row is checked first; nothing is saved if any row is wrong." onDone={() => qc.invalidateQueries({ queryKey: ['tariff-services'] })} /> : null}
    </>
  );
}
