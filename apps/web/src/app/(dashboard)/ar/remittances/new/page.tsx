'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { sum } from '@fintrack/shared';
import { api, CURRENCIES, OpenItem, Payer, RemittanceDetail } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatAmount, formatDate } from '@/lib/utils';

interface Line { invoiceNumber: string; sourceLineId: string; claimNumber: string; amount: string }
const blank = (): Line => ({ invoiceNumber: '', sourceLineId: '', claimNumber: '', amount: '' });

export default function NewRemittancePage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const [payerId, setPayerId] = useState('');
  const [reference, setReference] = useState('');
  const [receivedDate, setReceivedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('BANK_TRANSFER');
  const [currency, setCurrency] = useState('KES');
  const [lines, setLines] = useState<Line[]>([blank()]);
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled: !!companyId, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const open = useQuery({ queryKey: ['ar-open', companyId, payerId], enabled: !!companyId && !!payerId, queryFn: () => api<OpenItem[]>(`/ar/open-items?companyId=${companyId}&payerId=${payerId}`) });
  const adviceTotal = useMemo(() => sum(lines.filter((l) => l.amount).map((l) => l.amount)), [lines]);
  const create = useMutation({
    mutationFn: () =>
      api<RemittanceDetail>('/ar/remittances', {
        method: 'POST',
        body: JSON.stringify({
          companyId, payerId, reference, receivedDate, currency, amount, method,
          lines: lines.filter((l) => l.invoiceNumber && l.amount).map((l) => ({ invoiceNumber: l.invoiceNumber, amount: l.amount, ...(l.sourceLineId ? { sourceLineId: l.sourceLineId } : {}), ...(l.claimNumber ? { claimNumber: l.claimNumber } : {}) })),
        }),
      }),
    onSuccess: (r) => router.push(`/ar/remittances/${r.id}`),
  });
  const set = (i: number, patch: Partial<Line>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const overAdvice = amount && adviceTotal.gt(amount);

  return (
    <>
      <PageTitle title="Record remittance" crumbs={[{ label: 'Remittances', href: '/ar/remittances' }, { label: 'New' }]} />
      {create.error ? <div className="mb-4"><ErrorNotice error={create.error} /></div> : null}
      <div className="grid grid-cols-12 gap-6">
        <div className="col-span-12 space-y-6 xl:col-span-8">
          <Card>
            <CardHeader title="Bank credit" subtitle="Posted to unapplied receipts first; advice lines then settle invoice lines. Foreign currency lands in that currency's bank account at the approved rate of the value date." />
            <CardBody className="grid gap-4 sm:grid-cols-2">
              <div><label className="label" htmlFor="payer">Payer</label><select id="payer" className="input" value={payerId} onChange={(e) => setPayerId(e.target.value)}><option value="">Select payer</option>{payers.data?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
              <div><label className="label" htmlFor="ref">Bank reference</label><input id="ref" className="input" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="EFT / RTGS reference" /></div>
              <div><label className="label" htmlFor="date">Value date</label><input id="date" type="date" className="input" value={receivedDate} onChange={(e) => setReceivedDate(e.target.value)} /></div>
              <div className="grid grid-cols-[1fr_1.4fr_1.4fr] gap-3">
                <div><label className="label" htmlFor="ccy">Currency</label><select id="ccy" className="input" value={currency} onChange={(e) => setCurrency(e.target.value)}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></div>
                <div><label className="label" htmlFor="amt">Amount ({currency})</label><input id="amt" className="input" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" /></div>
                <div><label className="label" htmlFor="method">Method</label><select id="method" className="input" value={method} onChange={(e) => setMethod(e.target.value)}><option value="BANK_TRANSFER">Bank transfer</option><option value="MPESA">M-PESA</option><option value="CHEQUE">Cheque</option></select></div>
              </div>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Remittance advice" subtitle="Leave the line id empty for invoice-level advice. A claim number lets matching follow the payer's approved amounts." action={<Button size="sm" variant="outline" onClick={() => setLines([...lines, blank()])}><Plus size={14} />Line</Button>} />
            <CardBody className="space-y-3">
              {lines.map((l, i) => (
                <div key={i} className="grid gap-2 sm:grid-cols-[1.2fr_1.2fr_1fr_1fr_auto]">
                  <input className="input" placeholder="Invoice number" value={l.invoiceNumber} onChange={(e) => set(i, { invoiceNumber: e.target.value })} />
                  <input className="input" placeholder="Line id (optional)" value={l.sourceLineId} onChange={(e) => set(i, { sourceLineId: e.target.value })} />
                  <input className="input" placeholder="Claim (optional)" value={l.claimNumber} onChange={(e) => set(i, { claimNumber: e.target.value })} />
                  <input className="input" placeholder="Amount" value={l.amount} onChange={(e) => set(i, { amount: e.target.value })} />
                  <Button size="icon" variant="ghost" aria-label="Remove line" onClick={() => setLines(lines.length > 1 ? lines.filter((_, j) => j !== i) : [blank()])}><Trash2 size={16} /></Button>
                </div>
              ))}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-stroke pt-4 text-sm dark:border-stroke-dark">
                <span>Advice total <b className="text-dark dark:text-white">{formatAmount(adviceTotal.toFixed(2), currency)}</b>{amount && <> · unapplied after matching at most <b className="text-dark dark:text-white">{formatAmount((Number(amount) - Number(adviceTotal.toFixed(2))).toFixed(2), currency)}</b></>}</span>
                {overAdvice && <span className="text-red">Advice exceeds the amount received.</span>}
                <Button disabled={!payerId || !reference || !amount || !!overAdvice || create.isPending} onClick={() => create.mutate()}>Post and match</Button>
              </div>
            </CardBody>
          </Card>
        </div>
        <Card className="col-span-12 h-fit xl:col-span-4">
          <CardHeader title="Open items" subtitle="Click to add an advice line" />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Invoice / line</TH><TH>Due</TH><TH className="text-right">Open</TH></tr></THead>
              <tbody>
                {open.data?.filter((o) => o.currency === currency).map((o) => (
                  <TR key={o.id} className="cursor-pointer hover:bg-gray-1 dark:hover:bg-white/[0.03]" onClick={() => setLines([...lines.filter((l) => l.invoiceNumber || l.amount), { invoiceNumber: o.invoice.invoiceNumber, sourceLineId: o.line.sourceLineId, claimNumber: '', amount: o.open }])}>
                    <TD><span className="font-medium">{o.invoice.invoiceNumber}</span><span className="ml-1 text-xs text-dark-5">L{o.line.lineNo}</span></TD>
                    <TD>{formatDate(o.dueDate)}</TD>
                    <TD className="text-right">{formatAmount(o.open, o.currency)}</TD>
                  </TR>
                ))}
                {!payerId && <EmptyRow cols={3}>Pick a payer to see its open items.</EmptyRow>}
                {payerId && !open.isLoading && !open.data?.length && <EmptyRow cols={3}>Nothing open for this payer.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
