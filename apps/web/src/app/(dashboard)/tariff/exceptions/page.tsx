'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, TariffExceptionList, TariffExceptionRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { EXCEPTION_STATUS_LABEL, PRICE_CHECK_LABEL } from '@/components/tariff/labels';
import { formatAmount, formatDate } from '@/lib/utils';

export default function TariffExceptionsPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const [status, setStatus] = useState('OPEN');
  const q = useQuery({ queryKey: ['tariff-exceptions', companyId, status], enabled: !!companyId, queryFn: () => api<TariffExceptionList>(`/tariff/exceptions?companyId=${companyId}${status ? `&status=${status}` : ''}`) });
  const [selected, setSelected] = useState<string | null>(null);
  const d = q.data;
  const x = d?.exceptions.find((e) => e.id === selected) ?? null;
  const paged = usePagedRows(d?.exceptions, status);
  return (
    <>
      <PageTitle title="Billed price exceptions" crumbs={[{ label: 'Tariff', href: '/tariff' }, { label: 'Exceptions' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
        <Card className="xl:col-span-2">
          <CardHeader title="CliniTrack invoice lines checked against the tariff" subtitle={d ? `${d.summary.open} open: ${d.summary.above} above, ${d.summary.below} below, ${d.summary.noTariff} without an approved price. Net difference ${formatAmount(d.summary.netDifference)}. Differences are flagged only; billing corrects them in CliniTrack.` : ''} action={
            <select className="input w-40" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{Object.entries(EXCEPTION_STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          } />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Invoice</TH><TH>Service</TH><TH>Payer</TH><TH className="text-right">Billed</TH><TH className="text-right">Tariff</TH><TH className="text-right">Line difference</TH><TH>Result</TH></tr></THead>
              <tbody>
                {paged.rows.map((e) => (
                  <TR key={e.id} data-testid={`exception-${e.invoiceNumber}-${e.serviceCode}`} className={`cursor-pointer ${selected === e.id ? 'bg-gray-2 dark:bg-white/5' : ''}`} onClick={() => setSelected(e.id)}>
                    <TD className="font-medium text-dark dark:text-white">{e.invoiceNumber}<div className="text-xs font-normal text-dark-5">{formatDate(e.invoiceDate)}{e.facility ? ` · ${e.facility}` : ''}</div></TD>
                    <TD>{e.serviceCode}<div className="text-xs text-dark-5">{e.serviceName ?? 'not in the chargemaster'}</div></TD>
                    <TD>{e.payer?.code ?? 'Cash'}{e.schemeCode ? <div className="text-xs text-dark-5">{e.schemeCode}</div> : null}</TD>
                    <TD className="text-right">{formatAmount(e.billedPrice, '')}<div className="text-xs text-dark-5">× {e.quantity}</div></TD>
                    <TD className="text-right">{e.tariffPrice ? formatAmount(e.tariffPrice, '') : '—'}</TD>
                    <TD className="text-right">{e.lineDifference ? formatAmount(e.lineDifference, '') : '—'}</TD>
                    <TD><StatusBadge status={e.result} label={PRICE_CHECK_LABEL[e.result]} />{e.status !== 'OPEN' ? <div className="mt-1"><StatusBadge status={e.status} label={EXCEPTION_STATUS_LABEL[e.status]} /></div> : null}</TD>
                  </TR>
                ))}
                {!d?.exceptions.length && <EmptyRow cols={7}>{q.isLoading ? 'Loading…' : 'Nothing to show.'}</EmptyRow>}
              </tbody>
            </Table>
            <Pager {...paged.pager} noun={['exception', 'exceptions']} />
          </div>
        </Card>
        <div>{x ? <Settle key={x.id} e={x} canManage={!!d?.canManage} onDone={() => qc.invalidateQueries({ queryKey: ['tariff-exceptions'] })} /> : <Card><CardBody className="text-sm text-dark-5">Choose a line to settle it.</CardBody></Card>}</div>
      </div>
    </>
  );
}

function Settle({ e, canManage, onDone }: { e: TariffExceptionRow; canManage: boolean; onDone: () => void }) {
  const [text, setText] = useState('');
  const resolve = useMutation({ mutationFn: (status: 'CORRECTED' | 'ACCEPTED') => api(`/tariff/exceptions/${e.id}/resolve`, { method: 'POST', body: JSON.stringify({ status, resolution: text }) }), onSuccess: onDone });
  return (
    <Card>
      <CardHeader title={`${e.invoiceNumber} · ${e.serviceCode}`} subtitle={`Flagged ${formatDate(e.createdAt)}`} action={<StatusBadge status={e.status} label={EXCEPTION_STATUS_LABEL[e.status]} />} />
      <CardBody className="space-y-3 text-sm">
        {resolve.error ? <ErrorNotice error={resolve.error} /> : null}
        {e.status !== 'OPEN' ? <p>{EXCEPTION_STATUS_LABEL[e.status]}{e.resolvedBy ? ` by ${e.resolvedBy}` : ''}{e.resolvedAt ? `, ${formatDate(e.resolvedAt)}` : ''}: {e.resolution}</p> : canManage ? (
          <>
            <div><label className="label" htmlFor="ex">How it was settled</label><input id="ex" className="input" placeholder="e.g. Credit note CN-1022 issued in CliniTrack" value={text} onChange={(ev) => setText(ev.target.value)} /></div>
            <div className="flex gap-2">
              <Button size="sm" disabled={resolve.isPending || text.trim().length < 3} onClick={() => resolve.mutate('CORRECTED')}>Corrected</Button>
              <Button size="sm" variant="outline" disabled={resolve.isPending || text.trim().length < 3} onClick={() => resolve.mutate('ACCEPTED')}>Accept the difference</Button>
            </div>
          </>
        ) : <p className="text-dark-5">Open.</p>}
      </CardBody>
    </Card>
  );
}
