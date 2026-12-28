'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission } from '@fintrack/shared';
import { api, CashFlowClassRow, CashFlowFigures, CashFlowLineRow, CashFlowStatement, Period } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { permissionsInCompany } from '@/components/layout/nav';
import { Card, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatAmount, formatDate } from '@/lib/utils';

const CLASSES = ['CASH', 'OPERATING', 'INVESTING', 'FINANCING', 'NON_CASH'] as const;
const classLabel = (c: string) => ({ CASH: 'Cash and cash equivalents', OPERATING: 'Operating (working capital)', INVESTING: 'Investing', FINANCING: 'Financing', NON_CASH: 'Non-cash (added back)' } as Record<string, string>)[c] ?? c;

export default function CashFlowPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const canManage = permissionsInCompany(session.claims()?.roles ?? [], companyId).has(Permission.ACCOUNT_MANAGE);
  const periods = useQuery({ queryKey: ['periods', companyId], enabled: !!companyId, queryFn: () => api<Period[]>(`/periods?companyId=${companyId}`) });
  const [periodId, setPeriodId] = useState('');
  useEffect(() => {
    if (!periods.data || periods.data.some((p) => p.id === periodId)) return;
    const today = new Date().toISOString().slice(0, 10);
    const ended = periods.data.filter((p) => p.endDate.slice(0, 10) < today);
    setPeriodId((ended[ended.length - 1] ?? periods.data[0])?.id ?? '');
  }, [periods.data, periodId]);
  const s = useQuery({ queryKey: ['cash-flow', companyId, periodId], enabled: !!companyId && !!periodId, queryFn: () => api<CashFlowStatement>(`/reports/cash-flow?companyId=${companyId}&periodId=${periodId}`) });
  const classes = useQuery({ queryKey: ['cash-flow-classes', companyId], enabled: !!companyId, queryFn: () => api<CashFlowClassRow[]>(`/reports/cash-flow-classes?companyId=${companyId}`) });
  const setClass = useMutation({
    mutationFn: (x: { accountId: string; cls: string }) => api(`/accounts/${x.accountId}/cash-flow-class`, { method: 'POST', body: JSON.stringify({ cashFlowClass: x.cls || null }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['cash-flow-classes'] }); qc.invalidateQueries({ queryKey: ['cash-flow'] }); },
  });
  const d = s.data;
  return (
    <>
      <PageTitle
        title="Cash flow statement"
        crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Cash flow statement' }]}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select className="input w-auto" aria-label="Period" value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
              {periods.data?.map((p) => <option key={p.id} value={p.id}>{p.code}</option>)}
            </select>
            {d ? <ExportButtons section="CASH_FLOW" params={{ from: d.from, to: d.to }} /> : null}
          </div>
        }
      />
      {s.error || classes.error || setClass.error ? <div className="mb-4"><ErrorNotice error={s.error ?? classes.error ?? setClass.error} /></div> : null}
      <Card>
        <CardHeader
          title={d ? d.companyName : 'Cash flow statement'}
          menuTitle="Cash flow statement"
          subtitle={d ? `Indirect method, ${formatDate(d.from)} to ${formatDate(d.to)}, compared with ${formatDate(d.compareFrom)} to ${formatDate(d.compareTo)}. Base currency (${d.currency}).` : undefined}
          action={d ? <StatusBadge status={d.ties ? 'REVIEWED' : 'STALE'} label={d.ties ? 'Ties to cash' : 'Does not tie to cash'} /> : undefined}
        />
        {d ? (
          <div className="mt-4">
            <Table>
              <THead><tr><TH></TH><TH className="text-right">{d.periodCode ?? `${d.from} to ${d.to}`}</TH><TH className="text-right">{d.compareFrom.slice(0, 7)}</TH></tr></THead>
              <tbody>
                <Head>Operating activities</Head>
                <Line label="Surplus (deficit) for the period" a={d.current.surplus} b={d.comparative.surplus} />
                <Sub>Adjustments for non-cash items</Sub>
                <Lines pick={(f) => f.operating.adjustments} d={d} />
                <Sub>Changes in working capital</Sub>
                <Lines pick={(f) => f.operating.workingCapital} d={d} />
                <Line label="Net cash from operating activities" a={d.current.operating.total} b={d.comparative.operating.total} strong />
                <Head>Investing activities</Head>
                <Lines pick={(f) => f.investing.lines} d={d} />
                <Line label="Net cash from investing activities" a={d.current.investing.total} b={d.comparative.investing.total} strong />
                <Head>Financing activities</Head>
                <Lines pick={(f) => f.financing.lines} d={d} />
                <Line label="Net cash from financing activities" a={d.current.financing.total} b={d.comparative.financing.total} strong />
                <Line label="Net change in cash and cash equivalents" a={d.current.netChange} b={d.comparative.netChange} strong />
                <Line label="Effect of exchange rate changes on cash" a={d.current.fxEffect} b={d.comparative.fxEffect} />
                <Line label="Cash and cash equivalents at the start" a={d.current.openingCash} b={d.comparative.openingCash} />
                <Line label="Cash and cash equivalents at the end" a={d.current.closingCash} b={d.comparative.closingCash} strong testId="cf-closing" />
                <Line label="Difference to the ledger" a={d.current.difference} b={d.comparative.difference} testId="cf-difference" />
              </tbody>
            </Table>
          </div>
        ) : null}
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Where each balance sheet account goes" subtitle={canManage ? 'Derived from how the account is used (bank, float, asset cost, depreciation, equity). Override it where the default is wrong.' : 'Derived from how the account is used; changed by the chart of accounts owner.'} />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Account</TH><TH>Type</TH><TH>Derived</TH><TH>Section used</TH></tr></THead>
            <tbody>
              {classes.data?.map((c) => (
                <TR key={c.accountId}>
                  <TD className="font-medium text-dark dark:text-white">{c.code} {c.name}</TD>
                  <TD>{c.type.toLowerCase()}</TD>
                  <TD>{classLabel(c.derived)}</TD>
                  <TD>
                    {canManage ? (
                      <select className="input h-9 w-auto py-1" aria-label={`Cash flow section for ${c.code}`} value={c.set ?? ''} disabled={setClass.isPending} onChange={(e) => setClass.mutate({ accountId: c.accountId, cls: e.target.value })}>
                        <option value="">Derived ({classLabel(c.derived).toLowerCase()})</option>
                        {CLASSES.map((k) => <option key={k} value={k}>{classLabel(k)}</option>)}
                      </select>
                    ) : classLabel(c.cls)}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}

const Head = ({ children }: { children: string }) => <tr data-subsection={children}><td colSpan={3} className="px-4 pb-1 pt-4 font-semibold text-dark dark:text-white">{children}</td></tr>;
const Sub = ({ children }: { children: React.ReactNode }) => <tr><td colSpan={3} className="px-4 py-1 text-xs uppercase tracking-wide text-dark-5">{children}</td></tr>;
function Line({ label, a, b, strong, testId }: { label: string; a: string; b: string; strong?: boolean; testId?: string }) {
  return (
    <TR className={strong ? 'font-semibold text-dark dark:text-white' : ''}>
      <TD className={strong ? '' : 'pl-8'}>{label}</TD>
      <TD className="text-right tabular-nums" data-testid={testId}>{formatAmount(a, '')}</TD>
      <TD className="text-right tabular-nums">{formatAmount(b, '')}</TD>
    </TR>
  );
}
function Lines({ pick, d }: { pick: (f: CashFlowFigures) => CashFlowLineRow[]; d: CashFlowStatement }) {
  const cur = pick(d.current);
  const cmp = pick(d.comparative);
  const keys = [...new Set([...cur, ...cmp].map((l) => l.accountId ?? l.name))];
  if (!keys.length) return <Line label="None" a="0" b="0" />;
  return (
    <>
      {keys.map((k) => {
        const x = cur.find((l) => (l.accountId ?? l.name) === k);
        const y = cmp.find((l) => (l.accountId ?? l.name) === k);
        const l = x ?? y!;
        return <Line key={k} label={l.code ? `${l.code} ${l.name}` : l.name} a={x?.amount ?? '0'} b={y?.amount ?? '0'} />;
      })}
    </>
  );
}
