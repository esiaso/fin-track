'use client';

import Link from 'next/link';
import { Fragment } from 'react';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, PayerImportDetail, PayerImportLine } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';
import { session } from '@/lib/session';

const KIND_LABEL = { REMITTANCE: 'Remittance advice', CLAIM_STATUS: 'Claim status' } as const;
const FIELD_LABEL: Record<string, string> = {
  paymentReference: 'Payment reference', paymentDate: 'Payment date', currency: 'Currency', invoiceNumber: 'Invoice number', claimNumber: 'Claim number', lineId: 'Line ID',
  claimedAmount: 'Amount claimed', approvedAmount: 'Amount approved', rejectedAmount: 'Amount rejected', paidAmount: 'Amount paid', reasonCode: 'Reason code', reason: 'Reason',
  status: 'Status', statusDate: 'Status date', payerReference: 'Payer reference',
};
const amt = (v: string | null) => (v === null ? '' : formatAmount(v, ''));

export default function PayerUploadPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['payer-import', id], queryFn: () => api<PayerImportDetail>(`/ar/imports/${id}`) });
  const act = useMutation({
    mutationFn: (x: { path: string; body?: unknown }) => api<PayerImportDetail>(`/ar/imports/${id}/${x.path}`, { method: 'POST', body: JSON.stringify(x.body ?? {}) }),
    onSuccess: (r) => { qc.setQueryData(['payer-import', id], r); ['payer-imports', 'ar-remittances', 'ar-claims', 'ar-summary'].forEach((k) => qc.invalidateQueries({ queryKey: [k] })); },
  });
  const imp = q.data;
  const remit = imp?.kind === 'REMITTANCE';
  const mine = imp && session.claims()?.sub === imp.createdBy;
  const applied = imp?.status === 'APPLIED';

  return (
    <>
      <PageTitle title={imp ? `${imp.importNo} · ${KIND_LABEL[imp.kind]}` : 'Upload'} crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Payer file uploads', href: '/ar/uploads' }, { label: imp?.importNo ?? '' }]}
        action={imp?.status === 'DRAFT' ? (
          <div className="flex flex-wrap gap-2">
            {mine ? (
              <Button variant="outline" disabled={act.isPending} onClick={() => act.mutate({ path: 'cancel' })}>Cancel upload</Button>
            ) : (
              <>
                <Button variant="outline" disabled={act.isPending} onClick={() => { const reason = window.prompt('Reason for rejecting'); if (reason) act.mutate({ path: 'reject', body: { reason } }); }}>Reject</Button>
                <Button disabled={act.isPending || imp.errorCount > 0} onClick={() => act.mutate({ path: 'apply' })}>{act.isPending ? 'Applying…' : 'Apply'}</Button>
              </>
            )}
          </div>
        ) : null} />
      {q.error || act.error ? <div className="mb-4"><ErrorNotice error={q.error ?? act.error} /></div> : null}

      {imp ? (
        <>
          <div className="grid grid-cols-12 gap-4 2xl:gap-7">
            <Card className="col-span-12 xl:col-span-7">
              <CardHeader title={imp.fileName} subtitle={`${imp.payer.name} · ${imp.format} · headings on row ${imp.headerRow}`} action={<StatusBadge status={imp.status} />} />
              <CardBody className="space-y-2 text-sm">
                <p>
                  {imp.rowCount} rows: <b className={imp.errorCount ? 'text-red' : ''}>{imp.errorCount} in error</b>, {imp.warningCount} with warnings.
                  {imp.status === 'DRAFT' && (imp.errorCount
                    ? ' Rows in error must be fixed in the file and the file uploaded again; nothing in this upload can be applied.'
                    : mine ? ' Another person with the same access must apply it.' : ' Applying does what each row says below, in one step.')}
                </p>
                <p>Uploaded by {imp.createdByName} on {formatDate(imp.createdAt)}{imp.decidedBy ? `; ${imp.status.toLowerCase()} by ${imp.decidedByName} on ${formatDate(imp.decidedAt)}` : ''}.</p>
                {imp.rejectReason && <p>Reason: {imp.rejectReason}</p>}
                {applied && imp.result && (
                  <p data-testid="upload-result">
                    {remit
                      ? `Applied ${formatAmount(imp.result.applied ?? '0', '')} to invoices; ${formatAmount(imp.result.unapplied ?? '0', '')} left unapplied for follow-up. ${imp.result.claimsDecided ?? 0} claim decision(s) recorded.`
                      : `${imp.result.claimsDecided ?? 0} claim decision(s) and ${imp.result.statusChanges ?? 0} status change(s) recorded; ${imp.result.skipped ?? 0} row(s) skipped.`}
                    {imp.remittances.length ? <> Remittances: {imp.remittances.map((r, i) => <span key={r.id}>{i ? ', ' : ''}<Link className="font-medium text-primary" href={`/ar/remittances/${r.id}`}>{r.reference}</Link></span>)}.</> : null}
                  </p>
                )}
              </CardBody>
            </Card>
            <Card className="col-span-12 xl:col-span-5">
              <CardHeader title="Columns read" subtitle="Other columns were ignored and not kept" />
              <CardBody className="text-sm">
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                  {Object.entries(imp.mapping).map(([k, v]) => <Fragment key={k}><dt className="text-dark-5">{FIELD_LABEL[k] ?? k}</dt><dd className="font-medium text-dark dark:text-white">{v}</dd></Fragment>)}
                </dl>
                {imp.ignored.length ? <p className="mt-3 text-xs">Ignored: {imp.ignored.join(', ')}</p> : null}
              </CardBody>
            </Card>
          </div>

          <Card className="mt-4 2xl:mt-7">
            <CardHeader title="Rows" subtitle={applied ? 'What applying did with each row' : 'What applying will do with each row, checked against the books now (checked again when applied)'} />
            <div className="mt-4">
              <Table>
                <THead>
                  <tr>
                    <TH>Row</TH>
                    {remit ? <><TH>Payment</TH><TH>Invoice</TH><TH>Claim</TH><TH className="text-right">Approved</TH><TH className="text-right">Rejected</TH><TH className="text-right">Paid</TH><TH className="text-right">{applied ? 'Applied' : 'Will apply'}</TH></>
                      : <><TH>Claim</TH><TH>Payer status</TH><TH>Date</TH><TH className="text-right">Approved</TH><TH className="text-right">Rejected</TH><TH>Reason</TH></>}
                    <TH>Check</TH><TH>Notes</TH>
                  </tr>
                </THead>
                <tbody>
                  {imp.lines.map((l: PayerImportLine) => (
                    <TR key={l.id}>
                      <TD className="tabular-nums">{l.rowNo}</TD>
                      {remit ? (
                        <>
                          <TD>{l.paymentReference}<div className="text-xs">{formatDate(l.paymentDate)}{l.currency ? ` · ${l.currency}` : ''}</div></TD>
                          <TD>{l.invoiceId ? <Link className="text-primary" href={`/ar/invoices/${l.invoiceId}`}>{l.invoiceNumber}</Link> : l.invoiceNumber}{l.lineId && <div className="text-xs">{l.lineId}</div>}</TD>
                          <TD>{l.claimNumber}{l.claimStatus && <div className="text-xs">{l.claimStatus.replace('_', ' ').toLowerCase()}</div>}</TD>
                          <TD className="text-right tabular-nums">{amt(l.approvedAmount)}</TD>
                          <TD className="text-right tabular-nums">{amt(l.rejectedAmount)}</TD>
                          <TD className="text-right tabular-nums">{amt(l.paidAmount)}</TD>
                          <TD className="text-right font-medium tabular-nums">{amt(applied ? l.appliedAmount : l.expectedApplied)}</TD>
                        </>
                      ) : (
                        <>
                          <TD>{l.invoiceId ? <Link className="text-primary" href={`/ar/invoices/${l.invoiceId}`}>{l.claimNumber}</Link> : l.claimNumber}{l.lineId && <div className="text-xs">{l.lineId}</div>}{l.claimStatus && <div className="text-xs">now {l.claimStatus.replace('_', ' ').toLowerCase()}</div>}</TD>
                          <TD>{l.payerStatus ? <StatusBadge status={l.payerStatus} /> : null}</TD>
                          <TD>{formatDate(l.statusDate)}</TD>
                          <TD className="text-right tabular-nums">{amt(l.approvedAmount)}</TD>
                          <TD className="text-right tabular-nums">{amt(l.rejectedAmount)}</TD>
                          <TD className="max-w-[200px] whitespace-normal text-xs">{[l.reasonCode, l.reason].filter(Boolean).join(' · ')}</TD>
                        </>
                      )}
                      <TD>{l.outcome ? <StatusBadge status={l.outcome} /> : <StatusBadge status={l.check} />}</TD>
                      <TD className="max-w-[340px] whitespace-normal text-xs">{l.outcome ? l.outcomeNote : l.message}</TD>
                    </TR>
                  ))}
                  {!imp.lines.length && <EmptyRow cols={10}>No rows.</EmptyRow>}
                </tbody>
              </Table>
            </div>
          </Card>
        </>
      ) : null}
    </>
  );
}
