'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ProvisionRun, WriteOffRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

const BUCKET_LABEL: Record<string, string> = { current: 'Current', d1_30: '1–30', d31_60: '31–60', d61_90: '61–90', d91_180: '91–180', d180_plus: '180+' };

export default function WriteOffsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [asOf, setAsOf] = useState(() => new Date().toISOString().slice(0, 10));
  const wo = useQuery({ queryKey: ['ar-writeoffs', companyId], enabled: !!companyId, queryFn: () => api<WriteOffRow[]>(`/ar/write-offs?companyId=${companyId}`) });
  const runs = useQuery({ queryKey: ['ar-provisions', companyId], enabled: !!companyId, queryFn: () => api<ProvisionRun[]>(`/ar/provisions/runs?companyId=${companyId}`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['ar-writeoffs'] }); qc.invalidateQueries({ queryKey: ['ar-provisions'] }); };
  const decide = useMutation({ mutationFn: ({ id, approve }: { id: string; approve: boolean }) => api(`/ar/write-offs/${id}/decide`, { method: 'POST', body: JSON.stringify({ approve, note }) }), onSuccess: () => { setNote(''); refresh(); } });
  const createRun = useMutation({ mutationFn: () => api('/ar/provisions/runs', { method: 'POST', body: JSON.stringify({ companyId, asOf }) }), onSuccess: refresh });
  const approveRun = useMutation({ mutationFn: (id: string) => api(`/ar/provisions/runs/${id}/approve`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const cancelRun = useMutation({ mutationFn: (id: string) => api(`/ar/provisions/runs/${id}/cancel`, { method: 'POST', body: '{}' }), onSuccess: refresh });
  const err = wo.error ?? runs.error ?? decide.error ?? createRun.error ?? approveRun.error ?? cancelRun.error;
  const pending = wo.data?.filter((w) => w.status === 'REQUESTED' || w.status === 'FIRST_APPROVED') ?? [];
  const latest = runs.data?.[0];

  return (
    <>
      <PageTitle title="Write-offs & provisions" crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Write-offs & provisions' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 space-y-6 2xl:col-span-7">
          <Card>
            <CardHeader title="Write-off requests" subtitle="Posted against the allowance for doubtful debts. The approver must not be the requester. Large write-offs need a second approver." />
            {pending.length > 0 && <CardBody className="pb-0"><input className="input" placeholder="Decision note (required)" value={note} onChange={(e) => setNote(e.target.value)} /></CardBody>}
            <div className="mt-4">
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Debtor</TH><TH className="text-right">Amount</TH><TH>Reason</TH><TH>Requested</TH><TH>Status</TH><TH /></tr></THead>
                <tbody>
                  {wo.data?.map((w) => (
                    <TR key={w.id}>
                      <TD><Link className="text-primary" href={`/ar/invoices/${w.item.invoice.id}`}>{w.item.invoice.invoiceNumber}</Link></TD>
                      <TD>{w.item.payer?.name ?? `Patient ${w.item.patientRef}`}</TD>
                      <TD className="text-right">{formatAmount(w.amount)}</TD>
                      <TD className="max-w-[220px] truncate" title={w.reason}>{w.reason}</TD>
                      <TD>{formatDate(w.createdAt)}</TD>
                      <TD><StatusBadge status={w.status} />{w.status === 'FIRST_APPROVED' && <div className="text-xs text-dark-5">Awaiting second approver</div>}</TD>
                      <TD className="space-x-1 text-right">
                        {(w.status === 'REQUESTED' || w.status === 'FIRST_APPROVED') && <>
                          <Button size="sm" variant="success" disabled={note.length < 3 || decide.isPending} onClick={() => decide.mutate({ id: w.id, approve: true })}>Approve</Button>
                          <Button size="sm" variant="outline" disabled={note.length < 3 || decide.isPending} onClick={() => decide.mutate({ id: w.id, approve: false })}>Reject</Button>
                        </>}
                        {w.journalId && <Link className="text-sm text-primary" href={`/journals/${w.journalId}`}>Journal</Link>}
                      </TD>
                    </TR>
                  ))}
                  {!wo.isLoading && !wo.data?.length && <EmptyRow cols={7}>No write-offs requested. Request one from an invoice.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
          <Card>
            <CardHeader title="Provision runs" subtitle="Each run posts only the movement needed to bring the allowance to the required level" />
            <div className="mt-4">
              <Table>
                <THead><tr><TH>As of</TH><TH className="text-right">Required</TH><TH className="text-right">Existing</TH><TH className="text-right">Movement</TH><TH>Status</TH><TH /></tr></THead>
                <tbody>
                  {runs.data?.map((r) => (
                    <TR key={r.id}>
                      <TD>{formatDate(r.asOfDate)}</TD>
                      <TD className="text-right">{formatAmount(r.required)}</TD>
                      <TD className="text-right">{formatAmount(r.existing)}</TD>
                      <TD className={`text-right font-medium ${Number(r.delta) < 0 ? 'text-green' : ''}`}>{formatAmount(r.delta)}</TD>
                      <TD><StatusBadge status={r.status} /></TD>
                      <TD className="space-x-1 text-right">
                        {r.status === 'DRAFT' && <><Button size="sm" disabled={approveRun.isPending} onClick={() => approveRun.mutate(r.id)}>Approve & post</Button><Button size="sm" variant="ghost" onClick={() => cancelRun.mutate(r.id)}>Cancel</Button></>}
                        {r.journalId && <Link className="text-sm text-primary" href={`/journals/${r.journalId}`}>Journal</Link>}
                      </TD>
                    </TR>
                  ))}
                  {!runs.isLoading && !runs.data?.length && <EmptyRow cols={6}>No provision runs yet.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </div>
        <div className="col-span-12 space-y-6 2xl:col-span-5">
          <Card>
            <CardHeader title="Run the provision matrix" />
            <CardBody className="flex gap-2">
              <input type="date" className="input" value={asOf} onChange={(e) => setAsOf(e.target.value)} aria-label="As of" />
              <Button disabled={createRun.isPending} onClick={() => createRun.mutate()}>Calculate</Button>
            </CardBody>
          </Card>
          {latest && (
            <Card>
              <CardHeader title={`Matrix as of ${formatDate(latest.asOfDate)}`} subtitle="Exposure × rate by debtor type and ageing bucket (rates need finance sign-off, A-AR-06)" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Debtor type</TH><TH>Bucket</TH><TH className="text-right">Exposure</TH><TH className="text-right">Rate</TH><TH className="text-right">Provision</TH></tr></THead>
                  <tbody>
                    {latest.details.map((x) => (
                      <TR key={x.debtorType + x.bucket}><TD>{x.debtorType.replace(/_/g, ' ').toLowerCase()}</TD><TD>{BUCKET_LABEL[x.bucket] ?? x.bucket}</TD><TD className="text-right">{formatAmount(x.exposure, '')}</TD><TD className="text-right">{(Number(x.rate) * 100).toFixed(1)}%</TD><TD className="text-right font-medium">{formatAmount(x.provision, '')}</TD></TR>
                    ))}
                    {!latest.details.length && <EmptyRow cols={5}>No exposure.</EmptyRow>}
                  </tbody>
                </Table>
              </div>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
