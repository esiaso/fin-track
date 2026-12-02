'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CreditSettings, DunningRule } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';

/** Credit thresholds and the escalation ladder. Only credit administrators can change them; every change is audited. */
export default function CreditSettingsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['credit-settings', companyId], enabled: !!companyId, queryFn: () => api<CreditSettings>(`/credit/settings?companyId=${companyId}`) });
  const rules = useQuery({ queryKey: ['credit-rules', companyId], enabled: !!companyId, queryFn: () => api<DunningRule[]>(`/credit/rules?companyId=${companyId}`) });
  const [s, setS] = useState<CreditSettings | null>(null);
  const [r, setR] = useState<DunningRule[]>([]);
  useEffect(() => { if (settings.data) setS(settings.data); }, [settings.data]);
  useEffect(() => { if (rules.data) setR(rules.data); }, [rules.data]);
  const saveS = useMutation({ mutationFn: () => api('/credit/settings', { method: 'PUT', body: JSON.stringify({ companyId, watchUtilisationPct: s!.watchUtilisationPct, watchOverdueDays: Number(s!.watchOverdueDays), suspendOverdueDays: Number(s!.suspendOverdueDays), writeOffSecondApprovalAbove: s!.writeOffSecondApprovalAbove }) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['credit-settings'] }) });
  const saveR = useMutation({ mutationFn: () => api('/credit/rules', { method: 'PUT', body: JSON.stringify({ companyId, rules: r.map((x) => ({ ...x, daysOverdue: Number(x.daysOverdue) })) }) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['credit-rules'] }) });
  const err = settings.error ?? rules.error ?? saveS.error ?? saveR.error;
  const setRule = (i: number, patch: Partial<DunningRule>) => setR(r.map((x, n) => (n === i ? { ...x, ...patch } : x)));

  return (
    <>
      <PageTitle title="Credit rules" crumbs={[{ label: 'Credit control' }, { label: 'Credit rules' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 xl:col-span-5">
          {s && (
            <Card>
              <CardHeader title="Status thresholds" subtitle={s.isDefault ? 'Using the starting values' : 'Set for this company'} />
              <CardBody className="space-y-3 text-sm">
                <label className="block">On watch at this % of the limit<input className="input mt-1" inputMode="decimal" value={s.watchUtilisationPct} onChange={(e) => setS({ ...s, watchUtilisationPct: e.target.value })} /></label>
                <label className="block">On watch once the oldest item is this many days overdue<input className="input mt-1" type="number" value={s.watchOverdueDays} onChange={(e) => setS({ ...s, watchOverdueDays: Number(e.target.value) })} /></label>
                <label className="block">Suspended once the oldest item is this many days overdue<input className="input mt-1" type="number" value={s.suspendOverdueDays} onChange={(e) => setS({ ...s, suspendOverdueDays: Number(e.target.value) })} /></label>
                <label className="block">Write-offs above this amount (base currency) need a second approver<input className="input mt-1" inputMode="decimal" value={s.writeOffSecondApprovalAbove} onChange={(e) => setS({ ...s, writeOffSecondApprovalAbove: e.target.value })} /></label>
                <p className="text-dark-5">An account over its limit is always suspended.</p>
                <Button disabled={saveS.isPending} onClick={() => saveS.mutate()}>Save thresholds</Button>
              </CardBody>
            </Card>
          )}
        </div>
        <div className="col-span-12 xl:col-span-7">
          <Card>
            <CardHeader title="Escalation ladder" subtitle="Days past the due date for each step; each item gets each step once, and a later step can be reached directly" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Step</TH><TH>Name</TH><TH>Days overdue</TH><TH>Wording</TH><TH>On</TH></tr></THead>
                <tbody>
                  {r.map((x, i) => (
                    <TR key={x.code}>
                      <TD>{x.step}</TD>
                      <TD><input className="input" value={x.name} onChange={(e) => setRule(i, { name: e.target.value })} aria-label="Name" /></TD>
                      <TD><input className="input w-24" type="number" value={x.daysOverdue} onChange={(e) => setRule(i, { daysOverdue: Number(e.target.value) })} aria-label="Days overdue" /></TD>
                      <TD className="text-sm">{x.templateCode.replace(/_/g, ' ').toLowerCase()}</TD>
                      <TD><input type="checkbox" checked={x.active} onChange={(e) => setRule(i, { active: e.target.checked })} aria-label="Active" /></TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
            <CardBody><Button disabled={saveR.isPending || !r.length} onClick={() => saveR.mutate()}>Save ladder</Button></CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
