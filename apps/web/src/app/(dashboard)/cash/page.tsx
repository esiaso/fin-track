'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { BadgeCheck, Landmark, ListChecks, TriangleAlert } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, CASH_EXCEPTION_LABEL, CashException, CashPosition } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));
const EX_HREF: Record<string, (id: string | null) => string> = {
  STATEMENT_UNMATCHED: (id) => `/cash/reconcile?account=${id}`,
  GL_STALE: (id) => `/cash/reconcile?account=${id}`,
  PROPOSED_MATCH: (id) => `/cash/reconcile?account=${id}`,
  DRAFT_ENTRY: () => '/cash/entries',
  DRAFT_TRANSFER: () => '/cash/entries',
  CONTINUITY_GAP: () => '/cash/statements',
  RECON_OVERDUE: (id) => `/cash/reconciliations?account=${id}`,
  RECON_AWAITING_APPROVAL: (id) => `/cash/reconciliations?account=${id}`,
  NO_STATEMENT: () => '/cash/statements',
};

export default function CashOverview() {
  const { companyId } = useCompany();
  const enabled = !!companyId;
  const pos = useQuery({ queryKey: ['cash-position', companyId], enabled, queryFn: () => api<CashPosition>(`/cash/position?companyId=${companyId}`) });
  const ex = useQuery({ queryKey: ['cash-exceptions', companyId], enabled, queryFn: () => api<{ asOf: string; items: CashException[] }>(`/cash/exceptions?companyId=${companyId}`) });
  const rows = pos.data?.accounts ?? [];
  const base = pos.data?.totals[0];
  const reconciled = rows.filter((r) => r.lastReconciled && r.statement && r.lastReconciled.asOfDate === r.statement.periodTo).length;
  const unmatched = rows.reduce((a, r) => a + r.unmatchedStatement.count, 0);
  const exItems = ex.data?.items ?? [];
  const chart = rows.filter((r) => r.active).map((r) => ({ code: r.code, 'Book (GL)': Number(r.glBalance), 'Last statement': r.statement ? Number(r.statement.closingBalance) : 0 }));
  const err = pos.error ?? ex.error;

  return (
    <>
      <PageTitle title="Cash position" crumbs={[{ label: 'Cash & bank' }]} action={<ExportButtons section="CASH_POSITION" />} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={Landmark} tone="#BE185D" label="Cash per GL" value={formatAmount(base?.glBalance ?? '0', base?.currency ?? 'KES')} hint={`${rows.length} accounts · book balance today`} />
        <Stat icon={BadgeCheck} tone="#22AD5C" label="Reconciled to last statement" value={`${reconciled} of ${rows.filter((r) => r.statement).length}`} hint="approved reconciliation at the latest statement date" />
        <Stat icon={ListChecks} tone="#0B65B9" label="Statement lines to match" value={String(unmatched)} hint="bank lines with no ledger match yet" />
        <Stat icon={TriangleAlert} tone={exItems.length ? '#FF9C55' : '#22AD5C'} label="Exceptions" value={String(exItems.length)} hint="see the queue below" />
      </div>

      <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-8">
          <CardHeader title="Book versus bank" subtitle="GL balance today against each account's latest statement closing balance; the gap is uncleared and unrecorded items" />
          <CardBody className="h-[300px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                <XAxis dataKey="code" tickLine={false} axisLine={false} fontSize={12} />
                <YAxis tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
                <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2))} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                <Legend iconType="circle" wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="Book (GL)" fill="#BE185D" radius={[4, 4, 0, 0]} maxBarSize={36} />
                <Bar dataKey="Last statement" fill="#0B65B9" radius={[4, 4, 0, 0]} maxBarSize={36} />
              </BarChart>
            </ResponsiveContainer>
          </CardBody>
        </Card>
        <Card className="col-span-12 xl:col-span-4">
          <CardHeader title="Exception queue" subtitle="Clear these before signing off" />
          <CardBody className="space-y-2.5 text-sm">
            {exItems.map((x, i) => (
              <Link key={i} href={(EX_HREF[x.type] ?? (() => '/cash'))(x.bankAccountId)} className="flex items-start justify-between gap-3 rounded-lg px-1 py-0.5 hover:text-primary">
                <span>
                  <span className="font-medium text-dark dark:text-white">{CASH_EXCEPTION_LABEL[x.type] ?? x.type}</span>
                  <span className="block text-xs">{x.bankAccount ?? 'All accounts'} · {x.message}</span>
                </span>
                <span className="shrink-0 rounded-full bg-amber-soft px-2.5 py-0.5 text-xs font-semibold text-amber">{x.amount ? formatAmount(x.amount, '') : x.count}</span>
              </Link>
            ))}
            {!ex.isLoading && !exItems.length && <p>Nothing outstanding.</p>}
          </CardBody>
        </Card>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Accounts" subtitle="Book balance per GL, the bank's latest statement and where the reconciliation stands" />
        <div className="mt-4">
          <Table>
            <THead>
              <tr>
                <TH>Account</TH><TH className="text-right">Book (GL)</TH><TH>Last statement</TH><TH className="text-right">Statement balance</TH><TH>Reconciled to</TH>
                <TH className="text-right">To match</TH><TH className="text-right">Open in GL</TH>
              </tr>
            </THead>
            <tbody>
              {rows.map((r) => (
                <TR key={r.id}>
                  <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/cash/reconcile?account=${r.id}`}>{r.name}</Link><div className="text-xs">{r.code} · GL {r.account?.code}{r.accountNoLast4 ? ` · …${r.accountNoLast4}` : ''}</div></TD>
                  <TD className="text-right font-semibold text-dark dark:text-white">{formatAmount(r.glBalance, '')}</TD>
                  <TD>{r.statement ? <>{formatDate(r.statement.periodTo)}<div className="text-xs">{r.statement.statementRef}</div></> : <span className="text-amber">none</span>}</TD>
                  <TD className="text-right">{r.statement ? formatAmount(r.statement.closingBalance, '') : '—'}</TD>
                  <TD>{r.lastReconciled ? formatDate(r.lastReconciled.asOfDate) : <span className="text-amber">never</span>}{r.awaitingApproval && <div className="text-xs text-primary">{formatDate(r.awaitingApproval.asOfDate)} awaiting approval</div>}</TD>
                  <TD className="text-right">{r.unmatchedStatement.count ? <>{r.unmatchedStatement.count}<div className="text-xs">{formatAmount(r.unmatchedStatement.amount, '')}</div></> : '—'}</TD>
                  <TD className="text-right">{r.openGl.count ? <>{r.openGl.count}<div className="text-xs">{formatAmount(r.openGl.amount, '')}</div></> : '—'}</TD>
                </TR>
              ))}
              {!pos.isLoading && !rows.length && <EmptyRow cols={7}>No bank accounts yet. Register them under <Link className="text-primary" href="/cash/accounts">Bank accounts & rules</Link>.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
