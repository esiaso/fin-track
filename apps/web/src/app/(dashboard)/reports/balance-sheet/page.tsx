'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, BalanceSheet } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { StatementTable } from '@/components/statement-table';
import { formatAmount, formatDate } from '@/lib/utils';

/** Last day of the previous month. */
const lastMonthEnd = () => {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 0)).toISOString().slice(0, 10);
};

export default function BalanceSheetPage() {
  const { companyId } = useCompany();
  const [asOf, setAsOf] = useState(lastMonthEnd);
  const [compareAsOf, setCompareAsOf] = useState('');
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(asOf) && (!compareAsOf || /^\d{4}-\d{2}-\d{2}$/.test(compareAsOf));
  const s = useQuery({
    queryKey: ['balance-sheet', companyId, asOf, compareAsOf],
    enabled: !!companyId && valid,
    queryFn: () => api<BalanceSheet>(`/reports/balance-sheet?companyId=${companyId}&asOf=${asOf}${compareAsOf ? `&compareAsOf=${compareAsOf}` : ''}`),
  });
  const d = s.data;
  return (
    <>
      <PageTitle
        title="Balance sheet"
        crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Balance sheet' }]}
        action={
          <div className="flex flex-wrap items-end gap-2">
            <div><label className="label" htmlFor="bs-asof">As at</label><input id="bs-asof" type="date" className="input" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></div>
            <div><label className="label" htmlFor="bs-cmp">Compare with</label><input id="bs-cmp" type="date" className="input" value={compareAsOf} placeholder="previous month end" onChange={(e) => setCompareAsOf(e.target.value)} /></div>
            {d ? <ExportButtons section="BALANCE_SHEET" params={{ asOf }} /> : null}
          </div>
        }
      />
      {s.error ? <div className="mb-4"><ErrorNotice error={s.error} /></div> : null}
      <Card>
        <CardHeader
          title={d ? `${d.companyName} · at ${formatDate(d.asOf)}` : 'Balance sheet'}
          menuTitle="Balance sheet"
          subtitle={d ? `Company-wide, in ${d.currency}, compared with ${formatDate(d.compareAsOf)}. Revenue less expenses not yet closed to retained earnings is shown as its own equity line.` : undefined}
          action={d ? <StatusBadge status={d.balanced ? 'POSTED' : 'DEAD_LETTER'} label={d.balanced ? 'Balanced' : `Out of balance by ${formatAmount(d.difference, '')}`} /> : null}
        />
        <div className="mt-4">
          {d ? (
            <StatementTable
              sections={d.sections}
              currentLabel={d.asOf}
              comparativeLabel={d.compareAsOf}
              footer={[{ label: 'Total assets', figures: d.totalAssets, strong: true }, { label: 'Total liabilities and equity', figures: d.totalLiabilitiesAndEquity, strong: true }]}
            />
          ) : null}
        </div>
        {d && !d.balanced ? <CardBody><div className="rounded-[7px] bg-red-soft px-4 py-3 text-sm text-red">Assets do not equal liabilities plus equity. Check the trial balance for an out-of-balance currency.</div></CardBody> : null}
      </Card>
    </>
  );
}
