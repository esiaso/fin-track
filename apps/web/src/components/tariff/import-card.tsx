'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError, downloadFile, fileToBase64 } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/notice';

/** Upload of the chargemaster or the item cost list (CSV or Excel), with the row errors listed when it is refused. */
export function ImportCard({ kind, title, help, onDone }: { kind: 'SERVICES' | 'ITEM_COSTS'; title: string; help: string; onDone: () => void }) {
  const { companyId } = useCompany();
  const [file, setFile] = useState<File | null>(null);
  const up = useMutation({
    mutationFn: async () => api<{ rows?: number; added?: number; updated?: number; saved?: number }>('/tariff/imports', { method: 'POST', body: JSON.stringify({ companyId, kind, fileName: file!.name, content: await fileToBase64(file!) }) }),
    onSuccess: () => { setFile(null); onDone(); },
  });
  const errs = ((up.error as ApiError | null)?.details as { errors?: string[] } | undefined)?.errors ?? [];
  return (
    <Card className="mt-4 2xl:mt-7">
      <CardHeader title={title} subtitle={help} action={<Button size="sm" variant="outline" onClick={() => downloadFile(`/tariff/imports/template?kind=${kind}`, `${kind.toLowerCase()}-template.csv`)}>Template</Button>} />
      <CardBody className="space-y-3 text-sm">
        {up.error ? <ErrorNotice error={up.error} /> : null}
        {errs.length ? <ul className="list-disc pl-5 text-red" data-testid="import-errors">{errs.map((e) => <li key={e}>{e}</li>)}</ul> : null}
        {up.data ? <p className="text-green" data-testid="import-result">{up.data.saved != null ? `${up.data.saved} cost(s) saved.` : `${up.data.rows} row(s): ${up.data.added} added, ${up.data.updated} updated.`}</p> : null}
        <div className="flex flex-wrap items-center gap-3">
          <input type="file" accept=".csv,.xlsx" aria-label="Import file" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <Button size="sm" disabled={!file || up.isPending} onClick={() => up.mutate()}>Import</Button>
        </div>
      </CardBody>
    </Card>
  );
}
