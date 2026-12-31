'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, Company, IncomeStatement, Period } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { StatementTable } from '@/components/statement-table';
import { formatDate } from '@/lib/utils';

export default function IncomeStatementPage() {
  const { companyId } = useCompany();
  const enabled = !!companyId;
  const periods = useQuery({ queryKey: ['periods', companyId], enabled, queryFn: () => api<Period[]>(`/periods?companyId=${companyId}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const [periodId, setPeriodId] = useState('');
  const [facilityId, setFacilityId] = useState('');
  useEffect(() => {
    if (!periods.data || periods.data.some((p) => p.id === periodId)) return;
    const today = new Date().toISOString().slice(0, 10);
    const ended = periods.data.filter((p) => p.endDate.slice(0, 10) < today);
    setPeriodId((ended[ended.length - 1] ?? periods.data[0])?.id ?? '');
  }, [periods.data, periodId]);
  const s = useQuery({
    queryKey: ['income-statement', companyId, periodId, facilityId],
    enabled: enabled && !!periodId,
    queryFn: () => api<IncomeStatement>(`/reports/income-statement?companyId=${companyId}&periodId=${periodId}${facilityId ? `&facilityId=${facilityId}` : ''}`),
  });
  const d = s.data;
  return (
    <>
      <PageTitle
        title="Income statement"
        crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Income statement' }]}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select className="input w-auto" aria-label="Period" value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
              {periods.data?.map((p) => <option key={p.id} value={p.id}>{p.code}</option>)}
            </select>
            <select className="input w-auto" aria-label="Facility" value={facilityId} onChange={(e) => setFacilityId(e.target.value)}>
              <option value="">All facilities</option>
              {facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
            {d ? <ExportButtons section="INCOME_STATEMENT" params={{ from: d.from, to: d.to, facilityId: facilityId || undefined }} /> : null}
          </div>
        }
      />
      {s.error ? <div className="mb-4"><ErrorNotice error={s.error} /></div> : null}
      <Card>
        <CardHeader
          title={d ? `${d.companyName}${d.facility ? ` · ${d.facility.name}` : ''}` : 'Income statement'}
          menuTitle="Income statement"
          subtitle={d ? `${formatDate(d.from)} to ${formatDate(d.to)}, compared with ${formatDate(d.compareFrom)} to ${formatDate(d.compareTo)}. Posted journals at base-currency amounts (${d.currency}).` : undefined}
        />
        <div className="mt-4">
          {d ? (
            <StatementTable
              sections={d.sections}
              currentLabel={d.periodCode ?? `${d.from} to ${d.to}`}
              comparativeLabel={`${d.compareFrom.slice(0, 7)}`}
              footer={[{ label: 'Surplus (deficit) for the period', figures: d.surplus, strong: true }]}
            />
          ) : null}
        </div>
      </Card>
    </>
  );
}
