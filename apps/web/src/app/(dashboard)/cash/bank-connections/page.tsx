'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CircleAlert, XCircle } from 'lucide-react';
import { api, BankAccountRow, BankConnectionList, BankConnectionRow, BankTransferRow, ConnectionReadiness } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const CRED_LABEL: Record<string, string> = { consumerKey: 'Consumer key', consumerSecret: 'Consumer secret', securityCredential: 'Security credential', apiKey: 'API key', apiSecret: 'API secret', merchantCode: 'Merchant code' };
const when = (x: string | null) => (x ? new Date(x).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export default function BankConnectionsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const q = useQuery({ queryKey: ['bank-connections', companyId], enabled, queryFn: () => api<BankConnectionList>(`/banking/connections?companyId=${companyId}`) });
  const banks = useQuery({ queryKey: ['cash-banks', companyId], enabled, queryFn: () => api<BankAccountRow[]>(`/cash/bank-accounts?companyId=${companyId}`) });
  const attention = useQuery({ queryKey: ['bank-attention', companyId], enabled, queryFn: () => api<BankTransferRow[]>(`/banking/transfers?companyId=${companyId}&status=ATTENTION`) });
  const [selected, setSelected] = useState<string | null>(null);
  const refresh = () => ['bank-connections', 'bank-attention', 'cash-statements', 'bank-readiness'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const d = q.data;
  const sel = d?.connections.find((c) => c.id === selected) ?? null;
  const unconnected = (banks.data ?? []).filter((b) => b.active && (b.kind === 'BANK' || b.kind === 'MPESA') && !d?.connections.some((c) => c.bankAccount.id === b.id));
  return (
    <>
      <PageTitle title="Bank connections" crumbs={[{ label: 'Cash & bank', href: '/cash' }, { label: 'Bank connections' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {d && !d.callbacksReady && <div className="mb-4 rounded-md border border-amber bg-amber-soft px-4 py-3 text-sm text-dark">PUBLIC_API_URL is not set on the server, so M-PESA has nowhere to send results. Ask the administrator to set it before paying by M-PESA.</div>}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="Connections" subtitle="Each bank or M-PESA account FinTrack pays from or collects into. Released runs are sent through the connection of the account they pay from." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Account</TH><TH>Channel</TH><TH>Environment</TH><TH className="text-right">Out</TH><TH className="text-right">Paid</TH><TH className="text-right">Failed</TH></tr></THead>
              <tbody>
                {d?.connections.map((c) => (
                  <TR key={c.id} data-testid={`connection-${c.bankAccount.code}`} className={`cursor-pointer ${selected === c.id ? 'bg-gray-2 dark:bg-white/5' : ''}`} onClick={() => setSelected(c.id)}>
                    <TD className="font-medium text-dark dark:text-white">{c.bankAccount.code}<div className="text-xs font-normal text-dark-5">{c.bankAccount.name}</div></TD>
                    <TD>{c.providerLabel}{!c.active && <div className="text-xs text-red">switched off</div>}</TD>
                    <TD><StatusBadge status={c.environment} label={c.environment === 'SANDBOX' ? 'Sandbox' : 'Production'} /></TD>
                    <TD className="text-right">{c.transfers.submitted}</TD>
                    <TD className="text-right">{c.transfers.paid}</TD>
                    <TD className="text-right">{c.transfers.failed}{c.transfers.notApplied ? <div className="text-xs text-red">{c.transfers.notApplied} not applied</div> : null}</TD>
                  </TR>
                ))}
                {!d?.connections.length && <EmptyRow cols={6}>{q.isLoading ? 'Loading…' : 'No account is connected yet.'}</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
        <div className="space-y-4">
          {sel ? <ConnectionPanel key={sel.id} c={sel} canManage={!!d?.canManage} onDone={refresh} /> : null}
          {sel ? <GoLiveChecks key={`ready-${sel.id}`} c={sel} /> : <Card><CardBody className="text-sm text-dark-5">Choose a connection to see it, check its payments or fetch its statement.</CardBody></Card>}
          {d?.canManage && unconnected.length > 0 && <NewConnection companyId={companyId!} banks={unconnected} onDone={refresh} />}
        </div>
      </div>
      <Card className="mt-4">
        <CardHeader title="Payments needing attention" subtitle="No clear answer from the bank or M-PESA, or a result that could not be posted yet. Open the run to settle a payment by hand." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Reference</TH><TH>Payee</TH><TH className="text-right">Amount</TH><TH>Problem</TH><TH>Sent</TH></tr></THead>
            <tbody>
              {attention.data?.map((t) => (
                <TR key={t.id} data-testid={`attention-${t.reference}`}>
                  <TD className="font-medium"><a className="text-primary" href={t.sourceType === 'AP_PAYMENT_ITEM' ? `/ap/payment-runs/${t.runId}` : `/payroll/pay-runs/${t.runId}`}>{t.reference}</a></TD>
                  <TD className="text-xs">{t.payee}</TD>
                  <TD className="text-right">{formatAmount(t.amount, '')}</TD>
                  <TD className="max-w-[360px] whitespace-normal text-xs text-red">{t.applyError && !t.appliedAt ? `Not applied: ${t.applyError}` : t.lastError}</TD>
                  <TD className="text-xs">{when(t.submittedAt)}</TD>
                </TR>
              ))}
              {!attention.data?.length && <EmptyRow cols={5}>{attention.isLoading ? 'Loading…' : 'Nothing needs attention.'}</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}

function ConnectionPanel({ c, canManage, onDone }: { c: BankConnectionRow; canManage: boolean; onDone: () => void }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [f, setF] = useState({ environment: c.environment, shortCode: c.shortCode ?? '', initiatorName: c.initiatorName ?? '', c2bShortCode: c.c2bShortCode ?? '', active: c.active });
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const mpesa = c.provider === 'MPESA_DARAJA';
  const poll = useMutation({ mutationFn: () => api<{ checked: number; paid: number; failed: number; applied: number }>(`/banking/connections/${c.id}/poll`, { method: 'POST', body: '{}' }), onSuccess: (r) => { setMsg(`Checked ${r.checked}: ${r.paid} paid, ${r.failed} failed; ${r.applied} applied to their runs.`); onDone(); } });
  const pull = useMutation({ mutationFn: () => api<{ statement: { statementRef: string; lineCount: number } }>(`/banking/connections/${c.id}/statement`, { method: 'POST', body: '{}' }), onSuccess: (r) => { setMsg(`Statement ${r.statement.statementRef} imported with ${r.statement.lineCount} line(s).`); onDone(); } });
  const register = useMutation({ mutationFn: () => api(`/banking/connections/${c.id}/register-c2b`, { method: 'POST', body: '{}' }), onSuccess: () => { setMsg('M-PESA will now send paybill payments to FinTrack.'); onDone(); } });
  const save = useMutation({
    mutationFn: () => api(`/banking/connections/${c.id}`, { method: 'PATCH', body: JSON.stringify({ ...f, ...(mpesa ? {} : { shortCode: f.shortCode, initiatorName: undefined, c2bShortCode: undefined }), secrets: Object.keys(secrets).length ? secrets : undefined }) }),
    onSuccess: () => { setSecrets({}); setMsg('Saved.'); onDone(); },
  });
  const err = poll.error ?? pull.error ?? register.error ?? save.error;
  return (
    <Card>
      <CardHeader title={`${c.bankAccount.code} · ${c.providerLabel}`} subtitle={c.bankAccount.name} action={<StatusBadge status={c.environment} label={c.environment === 'SANDBOX' ? 'Sandbox' : 'Production'} />} />
      <CardBody className="space-y-3 text-sm">
        {err ? <ErrorNotice error={err} /> : null}
        {msg && <p className="text-green" data-testid="connection-message">{msg}</p>}
        <dl className="space-y-1">
          {mpesa && <div className="flex justify-between"><dt>B2C short code</dt><dd className="text-dark dark:text-white">{c.shortCode ?? '—'}</dd></div>}
          {mpesa && <div className="flex justify-between"><dt>Paybill (C2B)</dt><dd className="text-dark dark:text-white">{c.c2bShortCode ?? c.shortCode ?? '—'}</dd></div>}
          {mpesa && <div className="flex justify-between"><dt>Paybill URLs registered</dt><dd className="text-dark dark:text-white">{when(c.c2bRegisteredAt)}</dd></div>}
          {!mpesa && <div className="flex justify-between"><dt>Last checked with the bank</dt><dd className="text-dark dark:text-white">{when(c.lastPolledAt)}</dd></div>}
          <div className="flex justify-between"><dt>Credentials held</dt><dd className="text-right text-dark dark:text-white">{c.credentialsSet.length ? c.credentialsSet.map((k) => CRED_LABEL[k] ?? k).join(', ') : 'none'}</dd></div>
        </dl>
        <div className="flex flex-wrap gap-2">
          {!mpesa && <Button size="sm" variant="outline" disabled={poll.isPending} onClick={() => poll.mutate()}>Check payments now</Button>}
          {c.canPullStatement && <Button size="sm" variant="outline" disabled={pull.isPending} onClick={() => pull.mutate()}>Fetch statement</Button>}
          {c.collects && canManage && <Button size="sm" variant="outline" disabled={register.isPending} onClick={() => register.mutate()}>Register paybill URLs</Button>}
        </div>
        {!mpesa && <p className="text-xs text-dark-5">Simulated link: a payee reference containing CLOSED fails as a closed account; every other payment is paid on the next check.</p>}
        {canManage && (
          <div className="space-y-2 border-t border-stroke pt-3 dark:border-stroke-dark">
            <p className="font-medium text-dark dark:text-white">Change the connection</p>
            <select className="input" aria-label="Environment" value={f.environment} onChange={(e) => setF({ ...f, environment: e.target.value as 'SANDBOX' | 'PRODUCTION' })}><option value="SANDBOX">Sandbox</option><option value="PRODUCTION">Production</option></select>
            {mpesa && (
              <>
                <input className="input" aria-label="B2C short code" placeholder="B2C short code" value={f.shortCode} onChange={(e) => setF({ ...f, shortCode: e.target.value })} />
                <input className="input" aria-label="Initiator name" placeholder="Initiator name" value={f.initiatorName} onChange={(e) => setF({ ...f, initiatorName: e.target.value })} />
                <input className="input" aria-label="Paybill short code" placeholder="Paybill short code (if different)" value={f.c2bShortCode} onChange={(e) => setF({ ...f, c2bShortCode: e.target.value })} />
              </>
            )}
            {c.credentialKeys.map((k) => <input key={k} type="password" autoComplete="off" className="input" aria-label={CRED_LABEL[k] ?? k} placeholder={`${CRED_LABEL[k] ?? k}${c.credentialsSet.includes(k) ? ' (held; type to replace)' : ''}`} value={secrets[k] ?? ''} onChange={(e) => setSecrets({ ...secrets, [k]: e.target.value })} />)}
            <label className="flex items-center gap-2"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Connection switched on</label>
            <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>Save</Button>
            <p className="text-xs text-dark-5">Credentials are encrypted and never shown again. Every change is in the audit trail.</p>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function NewConnection({ companyId, banks, onDone }: { companyId: string; banks: BankAccountRow[]; onDone: () => void }) {
  const [bankAccountId, setBank] = useState('');
  const bank = banks.find((b) => b.id === bankAccountId);
  const provider = bank?.kind === 'MPESA' ? 'MPESA_DARAJA' : 'EQUITY_STUB';
  const [f, setF] = useState({ shortCode: '', initiatorName: '', c2bShortCode: '', consumerKey: '', consumerSecret: '', securityCredential: '' });
  const add = useMutation({
    mutationFn: () => api('/banking/connections', {
      method: 'POST',
      body: JSON.stringify(provider === 'MPESA_DARAJA'
        ? { companyId, bankAccountId, provider, environment: 'SANDBOX', shortCode: f.shortCode || undefined, initiatorName: f.initiatorName || undefined, c2bShortCode: f.c2bShortCode || undefined, secrets: Object.fromEntries(Object.entries({ consumerKey: f.consumerKey, consumerSecret: f.consumerSecret, securityCredential: f.securityCredential }).filter(([, v]) => v)) }
        : { companyId, bankAccountId, provider, environment: 'SANDBOX' }),
    }),
    onSuccess: () => { setBank(''); setF({ shortCode: '', initiatorName: '', c2bShortCode: '', consumerKey: '', consumerSecret: '', securityCredential: '' }); onDone(); },
  });
  return (
    <Card>
      <CardHeader title="Connect an account" subtitle="Bank accounts connect to Equity Bank (simulated for now); M-PESA accounts to Daraja. New connections start in the sandbox." />
      <CardBody className="space-y-2 text-sm">
        {add.error ? <ErrorNotice error={add.error} /> : null}
        <select className="input" aria-label="Account to connect" value={bankAccountId} onChange={(e) => setBank(e.target.value)}>
          <option value="">Choose an account…</option>
          {banks.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name} ({b.kind === 'MPESA' ? 'M-PESA' : 'bank'})</option>)}
        </select>
        {bank && provider === 'MPESA_DARAJA' && (
          <>
            <input className="input" aria-label="New B2C short code" placeholder="B2C short code, e.g. 600981" value={f.shortCode} onChange={(e) => setF({ ...f, shortCode: e.target.value })} />
            <input className="input" aria-label="New initiator name" placeholder="Initiator name" value={f.initiatorName} onChange={(e) => setF({ ...f, initiatorName: e.target.value })} />
            <input className="input" aria-label="New paybill short code" placeholder="Paybill short code (if different)" value={f.c2bShortCode} onChange={(e) => setF({ ...f, c2bShortCode: e.target.value })} />
            {(['consumerKey', 'consumerSecret', 'securityCredential'] as const).map((k) => <input key={k} type="password" autoComplete="off" className="input" aria-label={`New ${CRED_LABEL[k]}`} placeholder={CRED_LABEL[k]} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />)}
          </>
        )}
        <Button size="sm" disabled={!bankAccountId || add.isPending} onClick={() => add.mutate()}>Connect {bank ? (provider === 'MPESA_DARAJA' ? 'to M-PESA' : 'to Equity Bank') : ''}</Button>
      </CardBody>
    </Card>
  );
}

/** Go-live checks for the chosen connection; the live test signs in to Daraja (no money moves). */
function GoLiveChecks({ c }: { c: BankConnectionRow }) {
  const q = useQuery({ queryKey: ['bank-readiness', c.id, c.updatedAt], queryFn: () => api<ConnectionReadiness>(`/banking/connections/${c.id}/readiness`) });
  const test = useMutation({ mutationFn: () => api<ConnectionReadiness>(`/banking/connections/${c.id}/readiness-test`, { method: 'POST', body: '{}' }) });
  const r = test.data ?? q.data;
  const mpesa = c.provider === 'MPESA_DARAJA';
  return (
    <Card data-testid="go-live-checks">
      <CardHeader
        title="Go-live checks"
        subtitle={`For ${c.environment === 'SANDBOX' ? 'the sandbox' : 'production'}. A connection moves to production only when every required check passes.`}
        action={r ? <StatusBadge status={r.ready ? 'READY' : 'NOT_READY'} label={r.ready ? 'Ready' : 'Not ready'} /> : null}
      />
      <CardBody className="space-y-3 text-sm">
        {q.error || test.error ? <ErrorNotice error={(test.error ?? q.error)!} /> : null}
        <ul className="space-y-2">
          {r?.checks.map((x) => (
            <li key={x.key} className="flex gap-2" data-testid={`check-${x.key}`} data-ok={x.ok}>
              {x.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green" aria-label="passed" /> : x.level === 'BLOCKER' ? <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red" aria-label="required, failed" /> : <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber" aria-label="warning" />}
              <div>
                <div className="text-dark dark:text-white">{x.label}</div>
                {x.detail && (!x.ok || x.key === 'reachable') ? <div className="break-all text-xs text-dark-5">{x.detail}</div> : null}
              </div>
            </li>
          ))}
          {!r && <li className="text-dark-5">{q.isLoading ? 'Checking…' : ''}</li>}
        </ul>
        {mpesa && (
          <div className="flex items-center gap-3 border-t border-stroke pt-3 dark:border-stroke-dark">
            <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate()}>{test.isPending ? 'Testing…' : 'Test sign-in and callback address'}</Button>
            {test.data && <span className="text-xs text-dark-5">Tested {new Date(test.data.checkedAt).toLocaleTimeString('en-KE')}</span>}
          </div>
        )}
        {mpesa && <p className="text-xs text-dark-5">The test asks Daraja for a token with the consumer key and secret and calls FinTrack through its public address. No money moves. The runbook lists what Safaricom needs before go-live.</p>}
      </CardBody>
    </Card>
  );
}
