'use client';

import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api, TariffServiceDetail } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { SERVICE_CATEGORY_LABEL, SOURCE_LABEL } from '@/components/tariff/labels';
import { formatAmount, formatDate } from '@/lib/utils';

export default function ServicePage() {
  const { id } = useParams<{ id: string }>();
  const q = useQuery({ queryKey: ['tariff-service', id], queryFn: () => api<TariffServiceDetail>(`/tariff/services/${id}`) });
  const s = q.data;
  return (
    <>
      <PageTitle title={s ? `${s.code} ${s.name}` : 'Service'} crumbs={[{ label: 'Tariff', href: '/tariff' }, { label: s?.code ?? 'Service' }]} />
      {q.error ? <div className="mb-4"><ErrorNotice error={q.error} /></div> : null}
      {s ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3 2xl:gap-7">
          <Card className="xl:col-span-2">
            <CardHeader title="Prices" subtitle="Each payer and scheme has its own dated versions. A scheme price applies first, then the payer's price, then the cash price." />
            <div className="mt-4 space-y-6">
              {s.prices.map((p) => (
                <div key={`${p.payer?.code ?? 'CASH'}|${p.schemeCode ?? ''}`} data-testid={`price-${p.payer?.code ?? 'CASH'}${p.schemeCode ? `-${p.schemeCode}` : ''}`}>
                  <h3 className="mb-2 font-medium text-dark dark:text-white">{p.payer ? `${p.payer.code} ${p.payer.name}` : 'Cash price'}{p.schemeCode ? ` · scheme ${p.schemeCode}` : ''}{p.current ? ` · ${formatAmount(p.current.unitPrice, p.current.currency)} today` : ''}</h3>
                  <Table>
                    <THead><tr><TH>From</TH><TH className="text-right">Unit price</TH><TH>Set by</TH><TH>State</TH></tr></THead>
                    <tbody>
                      {p.history.map((h, i) => (
                        <TR key={i}>
                          <TD>{formatDate(h.effectiveFrom)}</TD>
                          <TD className="text-right">{h.unitPrice ? formatAmount(h.unitPrice, h.currency) : 'No price'}</TD>
                          <TD>{h.requestNo ?? (h.source === 'CLINITRACK' ? 'CliniTrack' : '—')}</TD>
                          <TD>{h.inForce ? <StatusBadge status="ACTIVE" label="In force" /> : h.future ? <StatusBadge status="UPCOMING" label="Starts later" /> : <StatusBadge status="CLOSED" label="Replaced" />}</TD>
                        </TR>
                      ))}
                    </tbody>
                  </Table>
                </div>
              ))}
              {!s.prices.length ? <p className="text-sm text-dark-5">No price yet. Set one in CliniTrack, or raise a price change.</p> : null}
            </div>
          </Card>
          <Card>
            <CardHeader title="Service" />
            <CardBody className="space-y-2 text-sm">
              <p>Category: {SERVICE_CATEGORY_LABEL[s.category as keyof typeof SERVICE_CATEGORY_LABEL] ?? s.category}</p>
              <p>Department: {s.departmentCode ?? '—'}</p>
              <p>Source: {SOURCE_LABEL[s.source] ?? s.source}</p>
              <p>Status: {s.active ? 'Active' : 'Inactive'}</p>
              {s.category === 'PACKAGE' ? (
                <div className="border-t border-stroke pt-3 dark:border-dark-3">
                  <h3 className="mb-2 font-medium text-dark dark:text-white">Included in the package</h3>
                  <Table>
                    <THead><tr><TH>Service</TH><TH className="text-right">Quantity</TH></tr></THead>
                    <tbody>
                      {s.components.map((c) => <TR key={c.serviceCode}><TD>{c.serviceCode}</TD><TD className="text-right">{c.quantity}</TD></TR>)}
                      {!s.components.length && <EmptyRow cols={2}>No components listed.</EmptyRow>}
                    </tbody>
                  </Table>
                </div>
              ) : null}
            </CardBody>
          </Card>
        </div>
      ) : null}
    </>
  );
}
