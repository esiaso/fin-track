'use client';

import { useState } from 'react';
import { FileDown, FileSpreadsheet } from 'lucide-react';
import { downloadFile } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Button } from '@/components/ui/button';

/** PDF and Excel export of one report section, built by the server with the signed-in person's access. */
export function ExportButtons({ section, params = {} }: { section: string; params?: Record<string, string | undefined> }) {
  const { companyId } = useCompany();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const go = async (format: 'PDF' | 'XLSX') => {
    if (!companyId) return;
    setBusy(format);
    setErr(null);
    const q = new URLSearchParams({ companyId, section, format });
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
    try {
      await downloadFile(`/reports/export?${q}`, `${section.toLowerCase()}.${format === 'PDF' ? 'pdf' : 'xlsx'}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {err && <span className="text-xs text-red">{err}</span>}
      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => go('PDF')}><FileDown size={15} />{busy === 'PDF' ? 'Preparing…' : 'PDF'}</Button>
      <Button size="sm" variant="outline" disabled={!!busy} onClick={() => go('XLSX')}><FileSpreadsheet size={15} />{busy === 'XLSX' ? 'Preparing…' : 'Excel'}</Button>
    </div>
  );
}
