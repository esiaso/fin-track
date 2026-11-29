'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api, EXCEPTION_LABEL, VoteHeadDrill } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

export default function VoteHeadDrillDown() {
  const { budgetId, voteHeadId } = useParams<{ budgetId: string; voteHeadId: string }>();
  const q = useQuery({ queryKey: ['bg-drill', budgetId, voteHeadId], queryFn: () => api<VoteHeadDrill>(`/budgets/${budgetId}/vote-heads/${voteHeadId}`) });
  const x = q.data;
  const f = x?.figures;
  const steps = f
    ? [
        ['Current appropriation', f.current, 'text-dark dark:text-white'],
        ['− Pre-committed (requisitions)', f.preCommitted, ''],
        ['− Committed (open PO lines)', f.committed, ''],
        ['− Received, not yet invoiced', f.receivedNotInvoiced, ''],
        ['− Actual (GL)', f.actual, ''],
        ['= Available', f.available, Number(f.available) < 0 ? 'text-red' : 'text-green'],
      ]
    : [];

  return (
    <>
      <PageTitle title={x ? `${x.voteHead.name}` : 'Vote head'} crumbs={[{ label: 'Budgets', href: '/budgets' }, { label: x?.voteHead.code ?? '…' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {x && f && (
        <>
          <div className="grid grid-cols-12 gap-4 2xl:gap-7">
            <Card className="col-span-12 lg:col-span-5">
              <CardHeader title="Position" subtitle={`${x.budget.name} · ${x.voteHead.code}`} />
              <CardBody className="space-y-2 text-sm">
                {steps.map(([label, v, cls]) => (
                  <div key={label} className={`flex justify-between ${label.startsWith('=') ? 'border-t border-stroke pt-2 font-bold dark:border-stroke-dark' : ''}`}>
                    <span>{label}</span><span className={`font-medium ${cls}`}>{formatAmount(v, '')}</span>
                  </div>
                ))}
                <div className="mt-4 rounded-lg bg-gray-1 p-3 text-xs dark:bg-white/[0.03]">
                  <div className="flex justify-between"><span>Receipts allocated (memo)</span><span className="font-semibold text-dark dark:text-white">{formatAmount(f.allocated, '')}</span></div>
                  <div className="flex justify-between"><span>Allocated, not yet spent</span><span className="font-semibold text-dark dark:text-white">{formatAmount(f.fundedBalance, '')}</span></div>
                </div>
              </CardBody>
            </Card>
            <Card className="col-span-12 lg:col-span-7">
              <CardHeader title="Appropriation history" subtitle={`Original ${formatAmount(x.appropriation.original, '')}`} />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Revision</TH><TH>Kind</TH><TH>Status</TH><TH>Reason</TH><TH className="text-right">Change</TH></tr></THead>
                  <tbody>
                    {x.appropriation.revisions.map((r) => (
                      <TR key={r.revNo}>
                        <TD>{r.revNo}<div className="text-xs">{formatDate(r.effectiveDate)}</div></TD>
                        <TD><StatusBadge status={r.kind} label={r.kind.toLowerCase()} /></TD>
                        <TD><StatusBadge status={r.status} /></TD>
                        <TD className="max-w-[240px] whitespace-normal text-xs">{r.reason}</TD>
                        <TD className={`text-right ${Number(r.amount) < 0 ? 'text-red' : 'text-green'}`}>{formatAmount(r.amount, '')}</TD>
                      </TR>
                    ))}
                    {!x.appropriation.revisions.length && <EmptyRow cols={5}>No revisions.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
              <CardBody className="pt-3 text-xs">
                GL accounts: {x.voteHead.accounts.map((m) => `${m.account?.code} ${m.account?.name}${m.facilityId ? ' (facility)' : ''}`).join(', ') || 'none mapped'}
              </CardBody>
            </Card>
          </div>

          <Card className="mt-4 2xl:mt-7">
            <CardHeader title="Commitments" subtitle="Requisition and PO lines dated in the budget year" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Document</TH><TH>Source</TH><TH>Date</TH><TH className="text-right">Committed</TH><TH className="text-right">Relieved</TH><TH className="text-right">Released</TH><TH className="text-right">Open</TH><TH>Status</TH></tr></THead>
                <tbody>
                  {x.commitments.map((c) => (
                    <TR key={c.id}>
                      <TD><Link className="font-medium text-dark hover:text-primary dark:text-white" href={`/budgets/commitments?id=${c.id}`}>{c.documentNo}</Link><div className="max-w-[220px] truncate text-xs">{c.description}</div></TD>
                      <TD><StatusBadge status={c.source} label={c.source === 'PO_LINE' ? 'PO' : 'Requisition'} /></TD>
                      <TD>{formatDate(c.commitDate)}</TD>
                      <TD className="text-right">{formatAmount(c.amount, '')}</TD>
                      <TD className="text-right">{Number(c.relieved) ? formatAmount(c.relieved, '') : '—'}</TD>
                      <TD className="text-right">{Number(c.released) ? formatAmount(c.released, '') : '—'}</TD>
                      <TD className="text-right font-semibold">{formatAmount(c.open, '')}</TD>
                      <TD className="space-x-1"><StatusBadge status={c.status} />{c.exception && <StatusBadge status={c.exception} label={EXCEPTION_LABEL[c.exception]} />}</TD>
                    </TR>
                  ))}
                  {!x.commitments.length && <EmptyRow cols={8}>No commitments.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>

          <div className="mt-4 grid grid-cols-12 gap-4 2xl:mt-7 2xl:gap-7">
            <Card className="col-span-12 xl:col-span-7">
              <CardHeader title="Actuals (GL)" subtitle="Posted lines on the mapped accounts; reversals net off" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Journal</TH><TH>Date</TH><TH>Account</TH><TH>Description</TH><TH className="text-right">Amount</TH></tr></THead>
                  <tbody>
                    {x.actuals.map((a, i) => (
                      <TR key={`${a.journal_id}-${i}`}>
                        <TD><Link className="text-primary" href={`/journals/${a.journal_id}`}>{a.journal_no ?? 'journal'}</Link><div className="text-xs">{a.source_entity_type ?? 'manual'}</div></TD>
                        <TD>{formatDate(a.journal_date)}</TD>
                        <TD>{a.account_code}</TD>
                        <TD className="max-w-[260px] truncate">{a.description}</TD>
                        <TD className={`text-right ${Number(a.amount) < 0 ? 'text-red' : ''}`}>{formatAmount(a.amount, '')}</TD>
                      </TR>
                    ))}
                    {!x.actuals.length && <EmptyRow cols={5}>No postings yet.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
            <Card className="col-span-12 xl:col-span-5">
              <CardHeader title="Allocations received" subtitle="Approved runs (memo, no journal)" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Run</TH><TH>Method</TH><TH>Service line</TH><TH className="text-right">Amount</TH></tr></THead>
                  <tbody>
                    {x.allocations.map((a, i) => (
                      <TR key={`${a.runNo}-${i}`}>
                        <TD>{a.runNo}<div className="text-xs">{formatDate(a.approvedAt)}</div></TD>
                        <TD><StatusBadge status={a.method} label={a.method.toLowerCase()} /></TD>
                        <TD>{a.serviceLine ?? '—'}</TD>
                        <TD className={`text-right ${Number(a.amount) < 0 ? 'text-red' : ''}`}>{formatAmount(a.amount, '')}</TD>
                      </TR>
                    ))}
                    {!x.allocations.length && <EmptyRow cols={4}>No allocations.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
        </>
      )}
    </>
  );
}
