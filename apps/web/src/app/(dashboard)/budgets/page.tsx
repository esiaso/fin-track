'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Coins, Gauge, Landmark, PiggyBank } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, BudgetPosition, BudgetRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount } from '@/lib/utils';

const kfmt = (v: number) => (Math.abs(v) >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}m` : Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v));
const pctOf = (u: string | null) => (u === null ? null : Number(u) * 100);

export default function BudgetOverview() {
  const { companyId } = useCompany();
  const enabled = !!companyId;
  const budgets = useQuery({ queryKey: ['bg-budgets', companyId], enabled, queryFn: () => api<BudgetRow[]>(`/budgets?companyId=${companyId}`) });
  const [budgetId, setBudgetId] = useState('');
  useEffect(() => {
    if (!budgetId && budgets.data?.length) setBudgetId((budgets.data.find((b) => b.status === 'APPROVED') ?? budgets.data[0]).id);
  }, [budgets.data, budgetId]);
  const pos = useQuery({ queryKey: ['bg-position', budgetId], enabled: !!budgetId, queryFn: () => api<BudgetPosition>(`/budgets/${budgetId}/position`) });
  const p = pos.data;
  const t = p?.totals;
  const chart = (p?.rows ?? []).filter((r) => Number(r.current) || Number(r.consumed)).map((r) => ({
    code: r.code.replace(/^VH-/, ''),
    Actual: Number(r.actual),
    'Received, not invoiced': Number(r.receivedNotInvoiced),
    Committed: Number(r.committed),
    'Pre-committed': Number(r.preCommitted),
    Available: Math.max(0, Number(r.available)),
  }));
  const err = budgets.error ?? pos.error;
  const util = pctOf(t?.utilisation ?? null);

  return (
    <>
      <PageTitle
        title="Budget vs commitment vs actual"
        crumbs={[{ label: 'Budgets' }]}
        action={
          <select className="input w-auto min-w-[260px]" value={budgetId} onChange={(e) => setBudgetId(e.target.value)}>
            {(budgets.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name} · {b.status.toLowerCase()}</option>)}
          </select>
        }
      />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {!budgets.isLoading && !budgets.data?.length && (
        <Card><CardBody>No budget yet. Set up <Link className="text-primary" href="/budgets/vote-heads">vote heads</Link>, then prepare an <Link className="text-primary" href="/budgets/appropriations">appropriation</Link>.</CardBody></Card>
      )}
      {p && t && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
            <Stat icon={PiggyBank} tone="#BE185D" label="Current appropriation" value={formatAmount(t.current)} hint={`original ${formatAmount(t.original, '')} · revisions ${formatAmount(t.revisions, '')}`} />
            <Stat icon={Gauge} tone={Number(t.available) < 0 ? '#F23030' : '#22AD5C'} label="Available to commit" value={formatAmount(t.available)} hint={util === null ? undefined : `${util.toFixed(1)}% consumed (encumbered + spent)`} />
            <Stat icon={Coins} tone="#0B65B9" label="Receipts allocated (memo)" value={formatAmount(t.allocated)} hint={`memo earmarks; allocated less spent ${formatAmount(t.fundedBalance, '')}`} />
            <Stat icon={Landmark} tone="#FF9C55" label="Bank cash per GL" value={formatAmount(p.bankCash)} hint="kept separate: an allocation is not a transfer" />
          </div>

          <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
            <Card className="col-span-12 xl:col-span-8">
              <CardHeader title="Consumption by vote head" subtitle="Actual (GL) + received-not-invoiced + PO commitments + requisition pre-commitments, against what is left" />
              <CardBody className="h-[320px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chart} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#E6EBF1" />
                    <XAxis dataKey="code" tickLine={false} axisLine={false} fontSize={11} interval={0} />
                    <YAxis tickLine={false} axisLine={false} fontSize={12} tickFormatter={kfmt} />
                    <Tooltip formatter={(v: number) => formatAmount(v.toFixed(2))} cursor={{ fill: 'rgba(190,24,93,0.06)' }} />
                    <Legend iconType="circle" wrapperStyle={{ fontSize: 12 }} />
                    <Bar dataKey="Actual" stackId="a" fill="#BE185D" maxBarSize={40} />
                    <Bar dataKey="Received, not invoiced" stackId="a" fill="#F472B6" maxBarSize={40} />
                    <Bar dataKey="Committed" stackId="a" fill="#0B65B9" maxBarSize={40} />
                    <Bar dataKey="Pre-committed" stackId="a" fill="#ADBDFF" maxBarSize={40} />
                    <Bar dataKey="Available" stackId="a" fill="#E6EBF1" maxBarSize={40} radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </CardBody>
            </Card>
            <div className="col-span-12 space-y-4 xl:col-span-4 2xl:space-y-7">
              <Card>
                <CardHeader title="Outside the budget" subtitle="Shown, never hidden" />
                <CardBody className="space-y-2.5 text-sm">
                  <Line label="GL expense on unmapped accounts" value={formatAmount(p.outsideBudget.unmappedActual, '')} warn={Number(p.outsideBudget.unmappedActual) !== 0} href="/budgets/vote-heads" />
                  <Line label={`Unassigned commitments (${p.outsideBudget.unassignedCount}${p.outsideBudget.unconvertedCount ? `, ${p.outsideBudget.unconvertedCount} waiting for an exchange rate` : ''})`} value={formatAmount(p.outsideBudget.unassignedCommitments, '')} warn={p.outsideBudget.unassignedCount > 0} href="/budgets/commitments?exceptions=true" />
                  <Line label="Budget exceptions to acknowledge" value={String(p.openExceptions)} warn={p.openExceptions > 0} href="/budgets/commitments?exceptions=true" />
                </CardBody>
              </Card>
              <Card>
                <CardHeader title="The five figures" />
                <CardBody className="space-y-2 text-xs leading-5">
                  <p><b className="text-dark dark:text-white">Appropriation</b> is the approved budget plus approved revisions.</p>
                  <p><b className="text-dark dark:text-white">Commitments</b> are open requisitions and PO lines, net of recoverable VAT; goods are relieved at GRN, services at invoice.</p>
                  <p><b className="text-dark dark:text-white">Actual</b> is posted GL on the vote head’s accounts: AP, payroll, doctors’ fees and journals.</p>
                  <p><b className="text-dark dark:text-white">Allocations</b> earmark verified receipts; they post nothing. <b className="text-dark dark:text-white">Bank cash</b> is the GL bank balance.</p>
                </CardBody>
              </Card>
            </div>
          </div>

          <Card className="mt-4 2xl:mt-7">
            <CardHeader title={`${p.budget.name}`} subtitle="Select a vote head for its commitments, GL lines and allocations" action={<StatusBadge status={p.budget.status} />} />
            <div className="mt-4">
              <Table>
                <THead>
                  <tr>
                    <TH>Vote head</TH><TH className="text-right">Current</TH><TH className="text-right">Pre-committed</TH><TH className="text-right">Committed</TH><TH className="text-right">Received n/i</TH>
                    <TH className="text-right">Actual</TH><TH className="text-right">Available</TH><TH className="text-right">Used</TH>
                  </tr>
                </THead>
                <tbody>
                  {p.rows.map((r) => {
                    const u = pctOf(r.utilisation);
                    return (
                      <TR key={r.voteHeadId}>
                        <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/budgets/${p.budget.id}/${r.voteHeadId}`}>{r.name}</Link><div className="text-xs">{r.code}</div></TD>
                        <TD className="text-right">{formatAmount(r.current, '')}{Number(r.revisions) ? <div className="text-xs">{Number(r.revisions) > 0 ? '+' : ''}{formatAmount(r.revisions, '')}</div> : null}</TD>
                        <TD className="text-right">{Number(r.preCommitted) ? formatAmount(r.preCommitted, '') : '—'}</TD>
                        <TD className="text-right">{Number(r.committed) ? formatAmount(r.committed, '') : '—'}</TD>
                        <TD className="text-right">{Number(r.receivedNotInvoiced) ? formatAmount(r.receivedNotInvoiced, '') : '—'}</TD>
                        <TD className="text-right">{formatAmount(r.actual, '')}</TD>
                        <TD className={`text-right font-semibold ${r.overBudget ? 'text-red' : 'text-dark dark:text-white'}`}>{formatAmount(r.available, '')}</TD>
                        <TD className="text-right">
                          {u === null ? '—' : (
                            <div className="ml-auto flex w-20 items-center gap-1.5">
                              <div className="h-1.5 flex-1 rounded-full bg-gray-2 dark:bg-white/10"><div className={`h-1.5 rounded-full ${u > 100 ? 'bg-red' : u > 85 ? 'bg-amber' : 'bg-primary'}`} style={{ width: `${Math.min(100, u)}%` }} /></div>
                              <span className="text-xs">{u.toFixed(0)}%</span>
                            </div>
                          )}
                        </TD>
                      </TR>
                    );
                  })}
                  {!p.rows.length && <EmptyRow cols={8}>No vote heads.</EmptyRow>}
                  {p.rows.length > 0 && (
                    <TR className="font-semibold">
                      <TD className="text-dark dark:text-white">Total</TD>
                      <TD className="text-right">{formatAmount(t.current, '')}</TD>
                      <TD className="text-right">{formatAmount(t.preCommitted, '')}</TD>
                      <TD className="text-right">{formatAmount(t.committed, '')}</TD>
                      <TD className="text-right">{formatAmount(t.receivedNotInvoiced, '')}</TD>
                      <TD className="text-right">{formatAmount(t.actual, '')}</TD>
                      <TD className="text-right">{formatAmount(t.available, '')}</TD>
                      <TD className="text-right">{util === null ? '—' : `${util.toFixed(0)}%`}</TD>
                    </TR>
                  )}
                </tbody>
              </Table>
            </div>
          </Card>
        </>
      )}
    </>
  );
}

function Line({ label, value, warn, href }: { label: string; value: string; warn: boolean; href: string }) {
  return (
    <Link href={href} className="flex items-center justify-between gap-3 hover:text-primary">
      <span>{label}</span>
      <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${warn ? 'bg-amber-soft text-amber' : 'bg-gray-2 text-dark-4 dark:bg-white/5 dark:text-dark-6'}`}>{value}</span>
    </Link>
  );
}
