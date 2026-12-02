'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { BookCheck, ClipboardList, Hourglass, AlertTriangle } from 'lucide-react';
import { api, Period, ReconPeriod, ReconState } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { Card, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Stat } from '@/components/ui/stat';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount } from '@/lib/utils';
import { RECON_LABEL } from '@/components/governance/labels';

const rank: Record<ReconState, number> = { STALE: 0, NOT_IN_REGISTER: 1, NOT_STARTED: 2, DRAFT: 3, PREPARED: 4, REVIEWED: 5, NOT_DUE: 6 };

export default function ReconciliationsPage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const qc = useQueryClient();
  const me = session.claims()?.sub;
  const periods = useQuery({ queryKey: ['periods', companyId], enabled: !!companyId, queryFn: () => api<Period[]>(`/periods?companyId=${companyId}`) });
  const [periodId, setPeriodId] = useState('');
  useEffect(() => {
    if (!periods.data || periods.data.some((p) => p.id === periodId)) return;
    const today = new Date().toISOString().slice(0, 10);
    const ended = periods.data.filter((p) => p.endDate.slice(0, 10) < today);
    setPeriodId((ended.find((p) => p.status === 'OPEN') ?? ended[ended.length - 1] ?? periods.data[0])?.id ?? '');
  }, [periods.data, periodId]);
  const q = useQuery({ queryKey: ['recon-period', periodId], enabled: !!periodId, queryFn: () => api<ReconPeriod>(`/governance/recon/periods/${periodId}`) });
  const start = useMutation({
    mutationFn: (registerId: string) => api<{ id: string }>(`/governance/recon/periods/${periodId}/start/${registerId}`, { method: 'POST', body: '{}' }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ['recon-period'] }); router.push(`/close/reconciliations/${r.id}`); },
  });
  const rows = [...(q.data?.rows ?? [])].sort((a, b) => rank[a.state] - rank[b.state] || a.code.localeCompare(b.code));
  const s = q.data?.summary;
  return (
    <>
      <PageTitle
        title="Account reconciliations"
        crumbs={[{ label: 'Month-end close', href: '/close' }, { label: 'Account reconciliations' }]}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <select className="input w-auto" aria-label="Period" value={periodId} onChange={(e) => setPeriodId(e.target.value)}>
              {periods.data?.map((p) => <option key={p.id} value={p.id}>{p.code}</option>)}
            </select>
            <Link href="/close/reconciliations/register"><Button variant="outline" size="sm">Register</Button></Link>
          </div>
        }
      />
      {q.error || start.error ? <div className="mb-4"><ErrorNotice error={q.error ?? start.error} /></div> : null}
      {s ? (
        <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:mb-7 2xl:gap-7">
          <Stat icon={ClipboardList} label="Due this period" value={String(s.due)} hint="Accounts in the register due at this period end" tone="#5750F1" />
          <Stat icon={BookCheck} label="Reviewed" value={`${s.reviewed} of ${s.due}`} hint="Signed off by the named reviewer (KPI 5.2)" tone="#22AD5C" />
          <Stat icon={Hourglass} label="Awaiting review" value={String(s.waiting)} hint="Prepared, not yet reviewed" tone="#3C50E0" />
          <Stat icon={AlertTriangle} label="Not in register" value={String(s.notInRegister)} hint="Balance sheet accounts with a balance and no owner" tone={s.notInRegister ? '#F59E0B' : '#22AD5C'} />
        </div>
      ) : null}
      <Card>
        <CardHeader title={q.data ? `Balance sheet accounts at ${q.data.period.endDate.slice(0, 10)}` : 'Balance sheet accounts'} subtitle="Each account has a named preparer and reviewer. The close checklist needs every due account reviewed, or a controller sign-off." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Account</TH><TH>Frequency</TH><TH>Preparer</TH><TH>Reviewer</TH><TH className="text-right">Ledger balance</TH><TH className="text-right">Unexplained</TH><TH>State</TH><TH></TH></tr></THead>
            <tbody>
              {rows.map((r) => (
                <TR key={r.accountId} data-testid={`recon-row-${r.code}`}>
                  <TD className="font-medium text-dark dark:text-white">{r.code} {r.name}</TD>
                  <TD>{r.frequency ? r.frequency.toLowerCase() : '—'}</TD>
                  <TD>{r.preparer?.name ?? '—'}</TD>
                  <TD>{r.reviewer?.name ?? '—'}</TD>
                  <TD className="text-right tabular-nums">{formatAmount(r.ledgerBalance, '')}</TD>
                  <TD className="text-right tabular-nums">{r.unexplained === null ? '—' : formatAmount(r.unexplained, '')}</TD>
                  <TD><StatusBadge status={r.state} label={RECON_LABEL[r.state]} /></TD>
                  <TD className="text-right">
                    {r.reconciliationId ? (
                      <Link className="font-medium text-primary" href={`/close/reconciliations/${r.reconciliationId}`}>Open</Link>
                    ) : r.state === 'NOT_STARTED' && r.registerId && r.preparer?.id === me ? (
                      <Button size="sm" disabled={start.isPending} onClick={() => start.mutate(r.registerId!)}>Start</Button>
                    ) : null}
                  </TD>
                </TR>
              ))}
              {!rows.length && <EmptyRow cols={8}>{q.isLoading ? 'Loading…' : 'No balance sheet accounts.'}</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
