'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission } from '@fintrack/shared';
import { Account, api, RevenueMappingRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { session } from '@/lib/session';
import { permissionsInCompany } from '@/components/layout/nav';
import { Card, CardHeader } from '@/components/ui/card';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

export default function RevenueAccountsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const canManage = permissionsInCompany(session.claims()?.roles ?? [], companyId).has(Permission.ACCOUNT_MANAGE);
  const rows = useQuery({ queryKey: ['revenue-mappings', companyId], enabled, queryFn: () => api<RevenueMappingRow[]>(`/revenue-mappings?companyId=${companyId}`) });
  const accounts = useQuery({ queryKey: ['accounts', companyId], enabled: enabled && canManage, queryFn: () => api<Account[]>(`/accounts?companyId=${companyId}`) });
  const revenue = (accounts.data ?? []).filter((a) => a.type === 'REVENUE' && a.isPostable && a.active);
  const save = useMutation({
    mutationFn: (x: { key: string; accountId: string }) => api('/revenue-mappings', { method: 'POST', body: JSON.stringify({ companyId, ...x }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['revenue-mappings'] }),
  });
  const error = rows.error ?? accounts.error ?? save.error;

  return (
    <>
      <PageTitle title="Revenue accounts" crumbs={[{ label: 'General ledger', href: '/journals' }, { label: 'Revenue accounts' }]} />
      {error ? <div className="mb-4"><ErrorNotice error={error} /></div> : null}
      <Card>
        <CardHeader
          title="Where each service posts"
          subtitle="The revenue account for each type of service CliniTrack bills. A change applies to invoices and credit notes booked from now on. An invoice waiting for an account is booked when it is replayed from the Integration inbox."
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Service type</TH><TH>Revenue account</TH><TH className="text-right">Invoices waiting</TH></tr></THead>
            <tbody>
              {(rows.data ?? []).map((r) => (
                <TR key={r.key}>
                  <TD className="font-medium text-dark dark:text-white">{r.label}</TD>
                  <TD>
                    {canManage ? (
                      <select className="input" aria-label={`Revenue account for ${r.label}`} value={r.account?.id ?? ''} disabled={save.isPending || accounts.isLoading} onChange={(e) => save.mutate({ key: r.key, accountId: e.target.value })}>
                        {!r.account && <option value="" disabled>Not set</option>}
                        {r.account && !revenue.some((a) => a.id === r.account!.id) && <option value={r.account.id}>{r.account.code} · {r.account.name}</option>}
                        {revenue.map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
                      </select>
                    ) : r.account ? `${r.account.code} · ${r.account.name}` : 'Not set'}
                  </TD>
                  <TD className="text-right tabular-nums">{r.waiting}</TD>
                </TR>
              ))}
              {!rows.isLoading && !rows.data?.length && <EmptyRow cols={3}>No service types.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
