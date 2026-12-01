'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApInvoiceRow, Company, PrepaymentRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

interface SupplierOpt { id: string; code: string; name: string; currency: string; status: string }

const STATE: Record<string, string> = { DRAFT: 'Awaiting approval', POSTED: 'Approved, unpaid', PARTIALLY_SETTLED: 'Part paid', SETTLED: 'Paid', REVERSED: 'Rejected' };

export default function Prepayments() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const list = useQuery({ queryKey: ['ap-prepayments', companyId], enabled, queryFn: () => api<PrepaymentRow[]>(`/ap/prepayments?companyId=${companyId}`) });
  const suppliers = useQuery({ queryKey: ['ap-suppliers', companyId], enabled, queryFn: () => api<SupplierOpt[]>(`/ap/suppliers?companyId=${companyId}`) });
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const company = companies.data?.find((c) => c.id === companyId);
  const blank = { supplierId: '', facilityId: '', poNumber: '', subtotal: '', taxAmount: '', purpose: '', dueDate: '' };
  const [f, setF] = useState(blank);
  const [sel, setSel] = useState<string | null>(null);
  const [apply, setApply] = useState({ invoiceId: '', amount: '' });
  const supplier = suppliers.data?.find((s) => s.id === f.supplierId);
  const chosen = list.data?.find((p) => p.id === sel) ?? null;
  const detail = useQuery({ queryKey: ['ap-prepayment', sel], enabled: !!sel, queryFn: () => api<PrepaymentRow>(`/ap/prepayments/${sel}`) });
  const invoices = useQuery({
    queryKey: ['ap-invoices', companyId, 'supplier', chosen?.supplierId],
    enabled: !!chosen && Number(chosen.available) > 0,
    queryFn: () => api<{ items: ApInvoiceRow[] }>(`/ap/invoices?companyId=${companyId}&supplierId=${chosen!.supplierId}`),
  });
  const openInvoices = (invoices.data?.items ?? []).filter((i) => i.kind === 'INVOICE' && ['POSTED', 'PARTIALLY_SETTLED'].includes(i.status) && i.currency === chosen?.currency && i.controlState === 'NONE');

  const refresh = () => ['ap-prepayments', 'ap-prepayment', 'ap-invoices', 'ap-due'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({
    mutationFn: () => api<PrepaymentRow>('/ap/prepayments', { method: 'POST', body: JSON.stringify({ companyId, facilityId: f.facilityId, supplierId: f.supplierId, currency: supplier?.currency ?? 'KES', subtotal: f.subtotal, taxAmount: f.taxAmount || undefined, purpose: f.purpose, poNumber: f.poNumber || undefined, dueDate: f.dueDate || undefined }) }),
    onSuccess: (p) => { setF(blank); setSel(p.id); refresh(); },
  });
  const act = useMutation({ mutationFn: (x: { path: string; body?: unknown }) => api(x.path, { method: 'POST', body: JSON.stringify(x.body ?? {}) }), onSuccess: () => { setApply({ invoiceId: '', amount: '' }); refresh(); } });
  const err = list.error ?? suppliers.error ?? create.error ?? act.error ?? detail.error;
  const d = detail.data;

  return (
    <>
      <PageTitle title="Supplier prepayments" crumbs={[{ label: 'Accounts payable', href: '/ap/invoices' }, { label: 'Prepayments' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-8">
          <CardHeader title="Prepayments" subtitle="Raised by AP, approved by a second person, paid in a payment run, then applied to the supplier's invoices" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Prepayment</TH><TH>Supplier</TH><TH>Purpose</TH><TH className="text-right">Amount</TH><TH className="text-right">Available</TH><TH>Status</TH><TH /></tr></THead>
              <tbody>
                {(list.data ?? []).map((p) => (
                  <TR key={p.id} className={sel === p.id ? 'bg-gray-1 dark:bg-dark-2' : undefined}>
                    <TD className="font-medium text-dark dark:text-white">{p.invoiceNumber}<div className="text-xs font-normal">{formatDate(p.invoiceDate)}{p.po ? ` · PO ${p.po.poNumber}` : ''}</div></TD>
                    <TD>{p.supplier.name}<div className="text-xs">{p.supplier.code}</div></TD>
                    <TD className="max-w-[220px] whitespace-normal text-xs">{p.purpose}</TD>
                    <TD className="text-right">{formatAmount(p.total, p.currency)}</TD>
                    <TD className="text-right">{formatAmount(p.available, p.currency)}</TD>
                    <TD><StatusBadge status={p.status} label={STATE[p.status]} /></TD>
                    <TD className="text-right">
                      <div className="flex justify-end gap-2">
                        {p.status === 'DRAFT' && (
                          <>
                            <Button size="sm" disabled={act.isPending} onClick={() => act.mutate({ path: `/ap/prepayments/${p.id}/approve` })}>Approve</Button>
                            <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/ap/prepayments/${p.id}/reject`, body: { note: 'Not supported by the contract' } })}>Reject</Button>
                          </>
                        )}
                        <Button size="sm" variant="outline" onClick={() => setSel(p.id)}>Open</Button>
                      </div>
                    </TD>
                  </TR>
                ))}
                {!list.isLoading && !list.data?.length && <EmptyRow cols={7}>No prepayments yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        <div className="col-span-12 space-y-4 2xl:col-span-4 2xl:space-y-7">
          {d && (
            <Card>
              <CardHeader title={`${d.invoiceNumber} · ${d.supplier.name}`} subtitle={STATE[d.status]} />
              <CardBody className="space-y-3 text-sm">
                <dl className="space-y-2">
                  {[['Amount', d.total], ['Withholding when paid', d.withholdingAmount], ['Paid', d.amountSettled], ['Applied to invoices', d.prepaymentApplied], ['Available to apply', d.available]].map(([k, v]) => (
                    <div key={k} className="flex justify-between"><dt>{k}</dt><dd className="font-medium text-dark dark:text-white">{formatAmount(v, d.currency)}</dd></div>
                  ))}
                  {d.journalId && <div className="flex justify-between"><dt>Posting</dt><dd><Link className="text-primary" href={`/journals/${d.journalId}`}>View journal</Link></dd></div>}
                </dl>
                {(d.status === 'POSTED' || d.status === 'PARTIALLY_SETTLED') && <p className="text-xs">Pay it from <Link className="text-primary" href="/ap/payment-runs/new">a new payment run</Link>; it is listed with the supplier&apos;s due invoices.</p>}
                {(d.applications ?? []).length > 0 && (
                  <div>
                    <div className="mb-1 font-medium text-dark dark:text-white">Applied to</div>
                    {d.applications!.map((a) => (
                      <div key={a.id} className="flex items-center justify-between gap-2 border-t border-stroke py-1.5 dark:border-stroke-dark">
                        <span><Link className="text-primary" href={`/ap/invoices/${a.invoice.id}`}>{a.invoice.invoiceNumber}</Link> · {formatDate(a.createdAt)}</span>
                        <span className="flex items-center gap-2">{formatAmount(a.amount, d.currency)}{a.reversedAt ? <StatusBadge status="REVERSED" label="Undone" /> : <Button size="sm" variant="ghost" disabled={act.isPending} onClick={() => act.mutate({ path: `/ap/prepayment-applications/${a.id}/undo`, body: { note: 'Applied to the wrong invoice' } })}>Undo</Button>}</span>
                      </div>
                    ))}
                  </div>
                )}
                {Number(d.available) > 0 && (
                  <div className="space-y-2 border-t border-stroke pt-3 dark:border-stroke-dark">
                    <div className="font-medium text-dark dark:text-white">Apply to an invoice</div>
                    <select aria-label="Invoice to apply to" className="input" value={apply.invoiceId} onChange={(e) => setApply({ ...apply, invoiceId: e.target.value })}>
                      <option value="">Select…</option>
                      {openInvoices.map((i) => <option key={i.id} value={i.id}>{i.invoiceNumber} · open {formatAmount(i.amountOpen, i.currency)}</option>)}
                    </select>
                    {!invoices.isLoading && !openInvoices.length && <p className="text-xs">No open invoices from this supplier in {d.currency} yet.</p>}
                    <input aria-label="Amount to apply" className="input" inputMode="decimal" placeholder={`Up to ${d.available}`} value={apply.amount} onChange={(e) => setApply({ ...apply, amount: e.target.value })} />
                    <Button className="w-full" disabled={!apply.invoiceId || !apply.amount || act.isPending} onClick={() => act.mutate({ path: `/ap/prepayments/${d.id}/apply`, body: apply })}>Apply</Button>
                  </div>
                )}
              </CardBody>
            </Card>
          )}
          <Card>
            <CardHeader title="Raise a prepayment" subtitle="A deposit the supplier needs before delivery. A second person approves it." />
            <CardBody className="grid items-start gap-3 md:grid-cols-2 2xl:grid-cols-1">
              <div><label className="label" htmlFor="pp-supplier">Supplier</label><select id="pp-supplier" className="input" value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })}><option value="">Select…</option>{(suppliers.data ?? []).filter((s) => s.status === 'ACTIVE').map((s) => <option key={s.id} value={s.id}>{s.name} ({s.currency})</option>)}</select></div>
              <div><label className="label" htmlFor="pp-facility">Facility</label><select id="pp-facility" className="input" value={f.facilityId} onChange={(e) => setF({ ...f, facilityId: e.target.value })}><option value="">Select…</option>{(company?.facilities ?? []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
              <div><label className="label" htmlFor="pp-po">PO number (optional)</label><input id="pp-po" className="input" value={f.poNumber} onChange={(e) => setF({ ...f, poNumber: e.target.value })} /></div>
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="pp-net">Amount before VAT</label><input id="pp-net" className="input" inputMode="decimal" value={f.subtotal} onChange={(e) => setF({ ...f, subtotal: e.target.value })} /></div>
                <div><label className="label" htmlFor="pp-vat">VAT</label><input id="pp-vat" className="input" inputMode="decimal" value={f.taxAmount} onChange={(e) => setF({ ...f, taxAmount: e.target.value })} /></div>
              </div>
              <div><label className="label" htmlFor="pp-purpose">Purpose</label><input id="pp-purpose" className="input" placeholder="30% deposit per contract clause 4" value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} /></div>
              <div><label className="label" htmlFor="pp-due">Pay by</label><input id="pp-due" type="date" className="input" value={f.dueDate} onChange={(e) => setF({ ...f, dueDate: e.target.value })} /></div>
              <Button className="w-full md:col-span-2 2xl:col-span-1" disabled={!f.supplierId || !f.facilityId || !f.subtotal || f.purpose.length < 3 || create.isPending} onClick={() => create.mutate()}>Submit for approval</Button>
            </CardBody>
          </Card>
        </div>
      </div>
    </>
  );
}
