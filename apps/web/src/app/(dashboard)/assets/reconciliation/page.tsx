'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, AssetReconRow, AssetRegister } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

const lastMonthEnd = () => {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 0)).toISOString().slice(0, 10);
};

export default function AssetReconciliationPage() {
  const { companyId } = useCompany();
  const [asOf, setAsOf] = useState(lastMonthEnd());
  const enabled = !!companyId && /^\d{4}-\d{2}-\d{2}$/.test(asOf);
  const rec = useQuery({ queryKey: ['asset-recon', companyId, asOf], enabled, queryFn: () => api<AssetReconRow[]>(`/assets/reconciliation?companyId=${companyId}&asOf=${asOf}`) });
  const reg = useQuery({ queryKey: ['asset-register', companyId, asOf], enabled, queryFn: () => api<AssetRegister>(`/assets/register?companyId=${companyId}&asOf=${asOf}`) });
  const off = (rec.data ?? []).filter((r) => Number(r.difference) !== 0);

  return (
    <>
      <PageTitle
        title="Register vs ledger"
        crumbs={[{ label: 'Fixed assets', href: '/assets' }, { label: 'Register vs ledger' }]}
        action={
          <div className="flex flex-wrap items-center gap-3">
            <input type="date" aria-label="As of" className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
            <ExportButtons section="ASSET_REGISTER" params={{ asOf }} />
          </div>
        }
      />
      {rec.error || reg.error ? <div className="mb-4"><ErrorNotice error={rec.error ?? reg.error} /></div> : null}

      <Card>
        <CardHeader
          title={`Each category's accounts at ${formatDate(asOf)}`}
          subtitle={off.length ? `${off.length} account(s) differ. A posting straight to an asset account, or a capitalisation still waiting for approval, shows here.` : 'The ledger agrees with the register. Accumulated depreciation is shown as a positive amount.'}
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Account</TH><TH>Holds</TH><TH className="text-right">Ledger</TH><TH className="text-right">Register</TH><TH className="text-right">Difference</TH></tr></THead>
            <tbody>
              {(rec.data ?? []).map((r) => (
                <TR key={r.accountId}>
                  <TD className="font-medium text-dark dark:text-white">{r.code} <span className="font-normal">{r.name}</span></TD>
                  <TD>{r.kind === 'COST' ? 'Cost' : 'Accumulated depreciation'}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(r.glBalance, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(r.registerBalance, '')}</TD>
                  <TD className={`text-right font-semibold tabular-nums ${Number(r.difference) ? 'text-red' : ''}`}>{formatAmount(r.difference, '')}</TD>
                </TR>
              ))}
              {!rec.isLoading && !rec.data?.length && <EmptyRow cols={5}>No asset categories set up.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title={`Register at ${formatDate(asOf)}`} subtitle="Assets capitalised by then and not yet disposed of, with depreciation posted by then" />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Asset</TH><TH>Description</TH><TH>Category</TH><TH>Facility</TH><TH>In service</TH><TH className="text-right">Cost</TH><TH className="text-right">Depreciated</TH><TH className="text-right">Net book value</TH></tr></THead>
            <tbody>
              {(reg.data?.rows ?? []).map((r) => (
                <TR key={r.id}>
                  <TD className="font-medium text-dark dark:text-white"><Link className="hover:text-primary" href={`/assets/${r.id}`}>{r.assetNo}</Link></TD>
                  <TD className="max-w-[280px] whitespace-normal">{r.description}</TD>
                  <TD>{r.category}</TD>
                  <TD>{r.facility}</TD>
                  <TD>{formatDate(r.inServiceDate)}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(r.cost, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(r.accumulated, '')}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(r.netBookValue, '')}</TD>
                </TR>
              ))}
              {reg.data?.rows.length ? (
                <TR className="bg-gray-1 dark:bg-white/[0.03]">
                  <TD className="font-semibold text-dark dark:text-white">Total</TD><TD /><TD /><TD /><TD />
                  <TD className="text-right font-semibold tabular-nums">{formatAmount(reg.data.totals.cost, '')}</TD>
                  <TD className="text-right font-semibold tabular-nums">{formatAmount(reg.data.totals.accumulated, '')}</TD>
                  <TD className="text-right font-semibold tabular-nums">{formatAmount(reg.data.totals.netBookValue, '')}</TD>
                </TR>
              ) : null}
              {!reg.isLoading && !reg.data?.rows.length && <EmptyRow cols={8}>No assets on the register at this date.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
