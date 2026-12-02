'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Paperclip, Download } from 'lucide-react';
import { api, DocList, downloadFile, fileToBase64 } from '@/lib/api';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/notice';
import { formatDate } from '@/lib/utils';

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * Supporting documents for a journal, reconciliation, compliance item or licence. Files are hashed on upload and checked
 * on download; removing one only hides it (with a reason), the stored copy is kept for the retention period.
 */
export function DocumentsPanel({ entityType, entityId, title = 'Supporting documents', subtitle, onChange }: { entityType: 'JOURNAL' | 'RECONCILIATION' | 'COMPLIANCE_ITEM' | 'LICENCE'; entityId: string; title?: string; subtitle?: string; onChange?: () => void }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [dlErr, setDlErr] = useState<Error | null>(null);
  const key = ['documents', entityType, entityId];
  const q = useQuery({ queryKey: key, queryFn: () => api<DocList>(`/governance/documents?entityType=${entityType}&entityId=${entityId}`) });
  const done = () => { qc.invalidateQueries({ queryKey: key }); onChange?.(); };
  const upload = useMutation({
    mutationFn: async (f: File) => api('/governance/documents', { method: 'POST', body: JSON.stringify({ entityType, entityId, fileName: f.name, content: await fileToBase64(f) }) }),
    onSuccess: () => { if (input.current) input.current.value = ''; done(); },
  });
  const remove = useMutation({ mutationFn: (id: string) => api(`/governance/documents/${id}/remove`, { method: 'POST', body: JSON.stringify({ reason }) }), onSuccess: () => { setRemoving(null); setReason(''); done(); } });
  const files = q.data?.files ?? [];
  return (
    <Card>
      <CardHeader title={title} subtitle={subtitle ?? 'Each file is hashed when attached and checked when opened'} />
      <CardBody className="space-y-3 text-sm">
        {(q.error || upload.error || remove.error || dlErr) && <ErrorNotice error={q.error ?? upload.error ?? remove.error ?? dlErr} />}
        {files.length ? (
          <ul className="space-y-2">
            {files.map((f) => (
              <li key={f.id} className={`rounded-lg border border-stroke p-2 dark:border-stroke-dark ${f.removedAt ? 'opacity-60' : ''}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className={`truncate font-medium text-dark dark:text-white ${f.removedAt ? 'line-through' : ''}`} title={f.fileName}>{f.fileName}</div>
                    <div className="text-xs text-dark-5">{size(f.sizeBytes)} · {f.uploadedBy} · {formatDate(f.uploadedAt)}</div>
                    {f.removedAt ? <div className="text-xs text-red">Removed by {f.removedBy}: {f.removeReason}</div> : <div className="truncate font-mono text-[10px] text-dark-5" title={`SHA-256 ${f.sha256}; kept until ${f.retainUntil}`}>SHA-256 {f.sha256.slice(0, 16)}…</div>}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {!f.removedAt && <Button size="sm" variant="outline" aria-label={`Download ${f.fileName}`} onClick={() => downloadFile(`/governance/documents/${f.id}/content`, f.fileName).then(() => setDlErr(null)).catch((e) => setDlErr(e))}><Download size={14} /></Button>}
                    {f.canRemove && <Button size="sm" variant="ghost" onClick={() => setRemoving(removing === f.id ? null : f.id)}>Remove</Button>}
                  </div>
                </div>
                {removing === f.id && (
                  <div className="mt-2 flex gap-2">
                    <input className="input h-9 py-1" placeholder="Why remove it?" value={reason} onChange={(e) => setReason(e.target.value)} />
                    <Button size="sm" variant="danger" disabled={reason.length < 3 || remove.isPending} onClick={() => remove.mutate(f.id)}>Remove</Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-dark-5">{q.isLoading ? 'Loading…' : 'Nothing attached yet.'}</p>
        )}
        {q.data?.canAdd ? (
          <label className="block">
            <span className="sr-only">Attach a file</span>
            <input ref={input} type="file" className="hidden" accept=".pdf,.png,.jpg,.jpeg,.csv,.txt,.xlsx,.xls,.docx,.doc,.eml" onChange={(e) => e.target.files?.[0] && upload.mutate(e.target.files[0])} />
            <Button size="sm" variant="outline" disabled={upload.isPending} onClick={() => input.current?.click()}><Paperclip size={14} />{upload.isPending ? 'Attaching…' : 'Attach a file'}</Button>
            <span className="ml-2 text-xs text-dark-5">PDF, image, spreadsheet, Word, CSV, text or email; up to 5 MB</span>
          </label>
        ) : q.data?.why ? <p className="text-xs text-dark-5">{q.data.why}</p> : null}
      </CardBody>
    </Card>
  );
}
