'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { FileSpreadsheet, FileText, Upload } from 'lucide-react';
import { api, downloadFile, Payer, PayerFileKind, PayerImportDetail, PayerImportRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { Pager, usePagedRows } from '@/components/ui/pager';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { cn, formatAmount, formatDate } from '@/lib/utils';

const KIND_LABEL: Record<PayerFileKind, string> = { REMITTANCE: 'Remittance advice', CLAIM_STATUS: 'Claim status' };
const KINDS: { kind: PayerFileKind; title: string; help: string }[] = [
  { kind: 'REMITTANCE', title: 'Remittance advice', help: 'What the payer paid, invoice by invoice, with any amounts approved or disallowed. Applying records one remittance per payment reference and matches it to the invoices and claims.' },
  { kind: 'CLAIM_STATUS', title: 'Claim status', help: 'The payer\'s decisions on submitted claims: approved, partially approved, rejected, queried. Applying updates the claims; nothing is posted to the ledger.' },
];

const toBase64 = (buf: ArrayBuffer) => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

export default function PayerUploadsPage() {
  const { companyId } = useCompany();
  const router = useRouter();
  const enabled = !!companyId;
  const [kind, setKind] = useState<PayerFileKind>('REMITTANCE');
  const [payerId, setPayerId] = useState('');
  const [file, setFile] = useState<{ name: string; content: string; size: number } | null>(null);
  const [tplErr, setTplErr] = useState<string | null>(null);
  const payers = useQuery({ queryKey: ['ar-payers', companyId], enabled, queryFn: () => api<Payer[]>(`/ar/payers?companyId=${companyId}`) });
  const list = useQuery({ queryKey: ['payer-imports', companyId], enabled, queryFn: () => api<PayerImportRow[]>(`/ar/imports?companyId=${companyId}`) });
  const upload = useMutation({
    mutationFn: () => api<PayerImportDetail>('/ar/imports', { method: 'POST', body: JSON.stringify({ companyId, payerId, kind, fileName: file!.name, content: file!.content }) }),
    onSuccess: (r) => router.push(`/ar/uploads/${r.id}`),
  });
  const onFile = async (f?: File) => {
    upload.reset();
    if (!f) return setFile(null);
    setFile({ name: f.name, size: f.size, content: toBase64(await f.arrayBuffer()) });
  };
  const template = async (format: 'CSV' | 'XLSX') => {
    setTplErr(null);
    try {
      await downloadFile(`/ar/imports/template?kind=${kind}&format=${format}`, `fintrack-${kind === 'REMITTANCE' ? 'remittance' : 'claim-status'}-template.${format.toLowerCase()}`);
    } catch (e) {
      setTplErr((e as Error).message);
    }
  };
  const current = KINDS.find((k) => k.kind === kind)!;

  const paged = usePagedRows(list.data);
  return (
    <>
      <PageTitle title="Payer file uploads" crumbs={[{ label: 'Receivables & claims', href: '/ar' }, { label: 'Payer file uploads' }]} />
      {list.error || payers.error ? <div className="mb-4"><ErrorNotice error={list.error ?? payers.error} /></div> : null}

      <Card>
        <CardHeader title="Upload a file from SHA or an insurer" subtitle="CSV or Excel (.xlsx), up to 5 MB. Columns are found by their headings, so the payer's own export usually works as it is. Nothing is posted until a second person applies the upload." />
        <CardBody>
          <div className="mb-5 flex flex-wrap gap-2" role="tablist">
            {KINDS.map((k) => (
              <button key={k.kind} role="tab" aria-selected={kind === k.kind} onClick={() => { setKind(k.kind); upload.reset(); }}
                className={cn('rounded-full px-4 py-1.5 text-sm font-medium transition', kind === k.kind ? 'bg-primary text-white' : 'bg-gray-2 text-dark-4 hover:text-dark dark:bg-white/5 dark:text-dark-6')}>{k.title}</button>
            ))}
          </div>
          <p className="mb-5 max-w-3xl text-sm">{current.help}</p>
          <form className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4" onSubmit={(e) => { e.preventDefault(); upload.mutate(); }}>
            <div>
              <label className="label" htmlFor="u-payer">Payer</label>
              <select id="u-payer" className="input" value={payerId} onChange={(e) => setPayerId(e.target.value)}>
                <option value="">Choose</option>
                {(payers.data ?? []).filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}
              </select>
            </div>
            <div className="xl:col-span-2">
              <label className="label" htmlFor="u-file">File</label>
              <input id="u-file" type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="input py-2" onChange={(e) => onFile(e.target.files?.[0])} />
              {file && <p className="mt-1 text-xs">{file.name} · {(file.size / 1024).toFixed(0)} KB{file.size > 5 * 1024 * 1024 ? ' · too large' : ''}</p>}
            </div>
            <div className="flex items-end"><Button type="submit" disabled={!payerId || !file || file.size > 5 * 1024 * 1024 || upload.isPending}><Upload size={16} />{upload.isPending ? 'Checking…' : 'Upload and check'}</Button></div>
          </form>
          {upload.error ? <div className="mt-4"><ErrorNotice error={upload.error} /></div> : null}
          <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-stroke pt-4 text-sm dark:border-stroke-dark">
            <span>FinTrack template for a {current.title.toLowerCase()}:</span>
            <Button size="sm" variant="outline" onClick={() => template('XLSX')}><FileSpreadsheet size={15} />Excel template</Button>
            <Button size="sm" variant="outline" onClick={() => template('CSV')}><FileText size={15} />CSV template</Button>
            {tplErr && <span className="text-xs text-red">{tplErr}</span>}
          </div>
        </CardBody>
      </Card>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader title="Uploads" subtitle="Uploaded by one person (ar:manage for remittances, claims:manage for claim status) and applied or rejected by another." />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>Upload</TH><TH>Type</TH><TH>Payer</TH><TH>File</TH><TH className="text-right">Rows</TH><TH className="text-right">Errors</TH><TH className="text-right">Warnings</TH><TH className="text-right">Paid</TH><TH>Status</TH><TH>Uploaded</TH></tr></THead>
            <tbody>
              {paged.rows.map((r) => (
                <TR key={r.id}>
                  <TD className="font-medium text-dark dark:text-white"><Link className="hover:text-primary" href={`/ar/uploads/${r.id}`}>{r.importNo}</Link></TD>
                  <TD>{KIND_LABEL[r.kind]}</TD>
                  <TD>{r.payer.name}</TD>
                  <TD className="max-w-[220px] truncate" title={r.fileName}>{r.fileName}</TD>
                  <TD className="text-right tabular-nums">{r.rowCount}</TD>
                  <TD className={cn('text-right tabular-nums', r.errorCount ? 'font-semibold text-red' : '')}>{r.errorCount}</TD>
                  <TD className="text-right tabular-nums">{r.warningCount}</TD>
                  <TD className="text-right tabular-nums">{r.kind === 'REMITTANCE' ? formatAmount(r.totalPaid, '') : ''}</TD>
                  <TD><StatusBadge status={r.status} /></TD>
                  <TD>{formatDate(r.createdAt)}<div className="text-xs">{r.createdByName}</div></TD>
                </TR>
              ))}
              {!list.isLoading && !list.data?.length && <EmptyRow cols={10}>No files uploaded yet.</EmptyRow>}
            </tbody>
          </Table>
          <Pager {...paged.pager} noun={['file', 'files']} />
        </div>
      </Card>
    </>
  );
}
