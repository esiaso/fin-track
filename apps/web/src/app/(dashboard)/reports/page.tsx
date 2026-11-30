'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { REPORT_SECTIONS } from '@fintrack/shared';
import { api, downloadFile, ReportRunRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';
import { formatDate } from '@/lib/utils';

const today = () => new Date().toISOString().slice(0, 10);
const kb = (n: number | null) => (n === null ? '—' : n > 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const SCREEN: Record<string, string> = {
  TRIAL_BALANCE: '/trial-balance', AR_AGEING: '/ar', CLAIM_TO_CASH: '/reports/claim-to-cash', AP_AGEING: '/ap/ageing', CASH_POSITION: '/cash', CASH_FORECAST: '/cash/forecast',
  RECON_EXCEPTIONS: '/cash', BUDGET_VS_ACTUAL: '/budgets', PAYROLL_LIABILITIES: '/payroll', STATUTORY_AGEING: '/payroll/remittances', DOCTOR_FUND: '/doctors', KPI_SCORECARDS: '/kpis',
};

export default function Reports() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const enabled = !!companyId;
  const [asOf, setAsOf] = useState(today());
  const [from, setFrom] = useState(today().slice(0, 8) + '01');
  const [picked, setPicked] = useState<string[]>(['TRIAL_BALANCE', 'AR_AGEING', 'CLAIM_TO_CASH', 'CASH_POSITION', 'CASH_FORECAST', 'BUDGET_VS_ACTUAL']);
  const [format, setFormat] = useState<'PDF' | 'XLSX'>('PDF');
  const [name, setName] = useState('Management pack');
  const [dlErr, setDlErr] = useState<string | null>(null);
  const runs = useQuery({ queryKey: ['report-runs', companyId], enabled, queryFn: () => api<ReportRunRow[]>(`/reports/runs?companyId=${companyId}`) });
  const run = useMutation({
    mutationFn: () => api<ReportRunRow>('/reports/packs/run', { method: 'POST', body: JSON.stringify({ companyId, sections: REPORT_SECTIONS.map((s) => s.code).filter((c) => picked.includes(c)), format, asOf, from, to: asOf, name }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['report-runs'] }),
  });
  const toggle = (c: string) => setPicked(picked.includes(c) ? picked.filter((x) => x !== c) : [...picked, c]);
  const dl = (r: ReportRunRow) => downloadFile(`/reports/runs/${r.id}/download`, r.fileName ?? 'pack').catch((e) => setDlErr((e as Error).message));
  const err = runs.error ?? run.error;

  return (
    <>
      <PageTitle title="Reports & management packs" crumbs={[{ label: 'Reporting' }]} action={
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2">Period from <input type="date" className="input w-auto" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="flex items-center gap-2">as of <input type="date" className="input w-auto" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></label>
        </div>
      } />
      {err || dlErr ? <div className="mb-4"><ErrorNotice error={err ?? { message: dlErr }} /></div> : null}
      <div className="grid grid-cols-12 gap-4 2xl:gap-7">
        <Card className="col-span-12 2xl:col-span-7">
          <CardHeader title="Reports" subtitle="Open a report on screen, or export it as PDF or Excel for the dates above. Exports use your own access." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Report</TH><TH /></tr></THead>
              <tbody>
                {REPORT_SECTIONS.map((s) => (
                  <TR key={s.code}>
                    <TD className="font-medium"><Link className="hover:text-primary" href={SCREEN[s.code] ?? '/reports'}>{s.title}</Link></TD>
                    <TD className="text-right"><div className="flex justify-end"><ExportButtons section={s.code} params={{ asOf, from, to: asOf }} /></div></TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
        <Card className="col-span-12 2xl:col-span-5">
          <CardHeader title="Build a management pack" subtitle="One file with a cover page, contents, a section per report and page numbers. Sections you cannot see are listed as not included." />
          <CardBody className="space-y-4">
            <div className="grid gap-2 sm:grid-cols-2">
              {REPORT_SECTIONS.map((s) => (
                <label key={s.code} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" className="h-4 w-4 accent-primary" checked={picked.includes(s.code)} onChange={() => toggle(s.code)} />{s.title}
                </label>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><label className="label">Name</label><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></div>
              <div><label className="label">Format</label><select className="input" value={format} onChange={(e) => setFormat(e.target.value as 'PDF' | 'XLSX')}><option value="PDF">PDF</option><option value="XLSX">Excel</option></select></div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled={run.isPending || !picked.length || name.length < 2 || !enabled} onClick={() => run.mutate()}>{run.isPending ? 'Building…' : 'Build pack'}</Button>
              <Link href="/reports/schedules" className="text-sm text-primary">Schedule it instead</Link>
            </div>
            {run.data && <p className="text-sm">Built <b>{run.data.fileName}</b> ({kb(run.data.sizeBytes)}). <button className="font-medium text-primary" onClick={() => dl(run.data!)}>Download</button>{run.data.error && <span className="block text-xs text-amber">{run.data.error}</span>}</p>}
          </CardBody>
        </Card>

        <Card className="col-span-12">
          <CardHeader title="Generated packs" subtitle="Kept with a SHA-256 fingerprint. Only the person who built a pack, its schedule's recipients and auditors can open it." />
          <div className="mt-4">
            <Table>
              <THead><tr><TH>Pack</TH><TH>As of</TH><TH>Format</TH><TH>Status</TH><TH>Size</TH><TH>Built by</TH><TH>Fingerprint</TH><TH /></tr></THead>
              <tbody>
                {(runs.data ?? []).map((r) => (
                  <TR key={r.id}>
                    <TD className="max-w-[280px] whitespace-normal font-medium">{r.name}<div className="text-xs font-normal">{r.sections.length} section(s){r.schedule ? ` · schedule: ${r.schedule.name}` : ''}</div>{r.error && <div className="text-xs font-normal text-amber">{r.error}</div>}</TD>
                    <TD>{formatDate(r.asOf)}</TD>
                    <TD>{r.format === 'XLSX' ? 'Excel' : 'PDF'}</TD>
                    <TD><StatusBadge status={r.status} /></TD>
                    <TD>{kb(r.sizeBytes)}</TD>
                    <TD>{r.requestedByName ?? '—'}<div className="text-xs">{new Date(r.createdAt).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}</div></TD>
                    <TD className="font-mono text-xs">{r.sha256 ? r.sha256.slice(0, 12) + '…' : '—'}</TD>
                    <TD className="text-right">{r.purgedAt ? <span className="text-xs">File removed (retention)</span> : r.status === 'DONE' && <Button size="sm" variant="outline" onClick={() => dl(r)}><Download size={15} />Download</Button>}</TD>
                  </TR>
                ))}
                {!runs.isLoading && !runs.data?.length && <EmptyRow cols={8}>No packs yet.</EmptyRow>}
              </tbody>
            </Table>
          </div>
        </Card>
      </div>
    </>
  );
}
