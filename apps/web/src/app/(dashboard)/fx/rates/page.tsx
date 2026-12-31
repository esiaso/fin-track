'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CURRENCIES, FxLatest, FxRateRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

const today = () => new Date().toISOString().slice(0, 10);
const rate = (r: string) => {
  const [i, f = ''] = r.split('.');
  return `${i}.${(f.replace(/0+$/, '') + '0000').slice(0, Math.max(4, f.replace(/0+$/, '').length))}`;
};

export default function ExchangeRatesPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [currency, setCurrency] = useState('');
  const latest = useQuery({ queryKey: ['fx-latest', companyId], enabled, queryFn: () => api<FxLatest>(`/fx/rates/latest?companyId=${companyId}`) });
  const rates = useQuery({ queryKey: ['fx-rates', companyId, currency], enabled, queryFn: () => api<FxRateRow[]>(`/fx/rates?companyId=${companyId}${currency ? `&currency=${currency}` : ''}`) });
  const [form, setForm] = useState({ currency: 'USD', rateDate: today(), rate: '' });
  const [csv, setCsv] = useState('');
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const refresh = () => ['fx-latest', 'fx-rates', 'fx-exposure'].forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  const create = useMutation({ mutationFn: () => api('/fx/rates', { method: 'POST', body: JSON.stringify({ companyId, ...form }) }), onSuccess: () => { setForm({ ...form, rate: '' }); refresh(); } });
  const importCsv = useMutation({ mutationFn: () => api<{ created: number; skipped: number }>('/fx/rates/import', { method: 'POST', body: JSON.stringify({ companyId, csv }) }), onSuccess: () => { setCsv(''); refresh(); } });
  const approve = useMutation({ mutationFn: (ids: string[]) => api('/fx/rates/approve', { method: 'POST', body: JSON.stringify({ companyId, ids }) }), onSuccess: () => { setPicked({}); refresh(); } });
  const reject = useMutation({ mutationFn: (id: string) => api(`/fx/rates/${id}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'Rate not confirmed against the source' }) }), onSuccess: refresh });

  const pending = (rates.data ?? []).filter((r) => r.status === 'DRAFT');
  const history = (rates.data ?? []).filter((r) => r.status !== 'DRAFT');
  const chosen = pending.filter((r) => picked[r.id]).map((r) => r.id);
  const base = latest.data?.baseCurrency ?? 'KES';
  const err = latest.error ?? rates.error ?? create.error ?? importCsv.error ?? approve.error ?? reject.error;

  const onFile = async (f: File | undefined) => {
    if (f) setCsv(await f.text());
  };

  const paged = usePagedRows(history, currency);
  return (
    <>
      <PageTitle title="Exchange rates" crumbs={[{ label: 'General ledger', href: '/journals' }, { label: 'Exchange rates' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      {importCsv.data ? <div className="mb-4 rounded-[7px] bg-green-soft px-4 py-3 text-sm text-green">Imported {importCsv.data.created} rate(s) for approval{importCsv.data.skipped ? `; ${importCsv.data.skipped} already approved at the same rate` : ''}.</div> : null}

      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 xl:col-span-4">
          <CardHeader title="Rates in use" subtitle={`${base} for one unit. A posting takes the latest approved rate on or before its date, up to ${latest.data?.maxAgeDays ?? 7} days old.`} />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Currency</TH><TH>Rate date</TH><TH className="text-right">Rate</TH></tr></THead>
              <tbody>
                {(latest.data?.rates ?? []).map((r) => (
                  <TR key={r.currency}>
                    <TD className="font-medium text-dark dark:text-white">{r.currency}</TD>
                    <TD>{formatDate(r.rateDate)}</TD>
                    <TD className="text-right tabular-nums">{rate(r.rate)}</TD>
                  </TR>
                ))}
                {!latest.isLoading && !latest.data?.rates.length && <EmptyRow cols={3}>No approved rates yet. Foreign-currency documents are refused until there are.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>

        <Card className="col-span-12 md:col-span-6 xl:col-span-4">
          <CardHeader title="Enter a rate" subtitle="Another person approves it before it is used" />
          <CardBody className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div><label className="label" htmlFor="fx-ccy">Currency</label><select id="fx-ccy" className="input" value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })}>{CURRENCIES.filter((c) => c !== base).map((c) => <option key={c}>{c}</option>)}</select></div>
              <div><label className="label" htmlFor="fx-date">Rate date</label><input id="fx-date" type="date" className="input" value={form.rateDate} onChange={(e) => setForm({ ...form, rateDate: e.target.value })} /></div>
            </div>
            <div><label className="label" htmlFor="fx-rate">{base} per 1 {form.currency}</label><input id="fx-rate" className="input" inputMode="decimal" placeholder="129.2500" value={form.rate} onChange={(e) => setForm({ ...form, rate: e.target.value })} /></div>
            <Button disabled={!/^\d+(\.\d{1,10})?$/.test(form.rate) || Number(form.rate) <= 0 || create.isPending} onClick={() => create.mutate()}>Submit for approval</Button>
          </CardBody>
        </Card>

        <Card className="col-span-12 md:col-span-6 xl:col-span-4">
          <CardHeader title="Import daily rates" subtitle="The CBK indicative rates download (Date, Currency, Mean) or any file with date, currency and rate columns" />
          <CardBody className="grid gap-3">
            <input type="file" accept=".csv,text/csv" className="text-sm" onChange={(e) => onFile(e.target.files?.[0])} />
            <textarea className="input min-h-[96px] font-mono text-xs" placeholder={'date,currency,rate\n2026-11-30,USD,129.2500'} value={csv} onChange={(e) => setCsv(e.target.value)} />
            <Button variant="outline" disabled={csv.trim().length < 10 || importCsv.isPending} onClick={() => importCsv.mutate()}>Import for approval</Button>
          </CardBody>
        </Card>
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader
          title="Awaiting approval"
          subtitle="Approving a rate for a day that already has one replaces it for postings from then on. Earlier postings keep the rate they used."
          action={<Button size="sm" disabled={!chosen.length || approve.isPending} onClick={() => approve.mutate(chosen)}>Approve selected ({chosen.length})</Button>}
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH className="w-10"><input type="checkbox" aria-label="Select all" checked={!!pending.length && chosen.length === pending.length} onChange={(e) => setPicked(Object.fromEntries(pending.map((r) => [r.id, e.target.checked])))} /></TH><TH>Currency</TH><TH>Rate date</TH><TH className="text-right">Rate</TH><TH>Source</TH><TH>Entered</TH><TH /></tr></THead>
            <tbody>
              {pending.map((r) => (
                <TR key={r.id}>
                  <TD><input type="checkbox" aria-label={`Select ${r.currency} ${r.rateDate}`} checked={!!picked[r.id]} onChange={(e) => setPicked({ ...picked, [r.id]: e.target.checked })} /></TD>
                  <TD className="font-medium text-dark dark:text-white">{r.currency}</TD>
                  <TD>{formatDate(r.rateDate)}</TD>
                  <TD className="text-right tabular-nums">{rate(r.rate)}</TD>
                  <TD>{r.source === 'IMPORT' ? 'Imported' : 'Entered'}</TD>
                  <TD>{formatDate(r.createdAt)}</TD>
                  <TD className="text-right"><Button size="sm" variant="ghost" disabled={reject.isPending} onClick={() => reject.mutate(r.id)}>Reject</Button></TD>
                </TR>
              ))}
              {!rates.isLoading && !pending.length && <EmptyRow cols={7}>Nothing awaiting approval.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader
          title="Rate history"
          action={<select aria-label="Filter by currency" className="input w-32" value={currency} onChange={(e) => setCurrency(e.target.value)}><option value="">All</option>{CURRENCIES.filter((c) => c !== base).map((c) => <option key={c}>{c}</option>)}</select>}
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Currency</TH><TH>Rate date</TH><TH className="text-right">Rate</TH><TH>Source</TH><TH>Status</TH><TH>Decided</TH></tr></THead>
            <tbody>
              {paged.rows.map((r) => (
                <TR key={r.id}>
                  <TD className="font-medium text-dark dark:text-white">{r.currency}</TD>
                  <TD>{formatDate(r.rateDate)}</TD>
                  <TD className="text-right tabular-nums">{rate(r.rate)}</TD>
                  <TD>{r.source === 'IMPORT' ? 'Imported' : 'Entered'}</TD>
                  <TD><StatusBadge status={r.status} />{r.rejectReason && <div className="mt-0.5 text-xs">{r.rejectReason}</div>}</TD>
                  <TD>{formatDate(r.decidedAt)}</TD>
                </TR>
              ))}
              {!rates.isLoading && !history.length && <EmptyRow cols={6}>No rates yet.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['rate', 'rates']} />
        </div>
      </Card>
    </>
  );
}
