'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, LetterTemplateRow } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, THead, TH, TR, TD } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { formatDate } from '@/lib/utils';

/** Letter wording: every change is a new version with a reason, earlier versions stay as sent. Only credit administrators can change it. */
export default function LetterTemplatesPage() {
  const { companyId } = useCompany();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['credit-templates', companyId], enabled: !!companyId, queryFn: () => api<{ placeholders: Record<string, string>; templates: LetterTemplateRow[] }>(`/credit/templates?companyId=${companyId}`) });
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState({ subject: '', body: '', reason: '' });
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  const t = q.data?.templates.find((x) => x.id === sel) ?? q.data?.templates[0];
  useEffect(() => {
    if (t?.current) setDraft({ subject: t.current.subject, body: t.current.body, reason: '' });
    setViewVersion(null);
  }, [t?.id, t?.currentVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({ mutationFn: () => api(`/credit/templates/${t!.id}/versions`, { method: 'POST', body: JSON.stringify(draft) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['credit-templates'] }) });
  const shown = viewVersion ? t?.versions.find((v) => v.version === viewVersion) : null;
  const err = q.error ?? save.error;

  return (
    <>
      <PageTitle title="Letter wording" crumbs={[{ label: 'Credit control' }, { label: 'Letter wording' }]} />
      {err ? <div className="mb-4"><ErrorNotice error={err} /></div> : null}
      <div className="mb-4 flex flex-wrap gap-2">
        {q.data?.templates.map((x) => <Button key={x.id} size="sm" variant={x.id === t?.id ? 'primary' : 'outline'} onClick={() => setSel(x.id)}>{x.name}</Button>)}
      </div>
      {t && (
        <div className="grid grid-cols-12 gap-6">
          <div className="col-span-12 space-y-6 xl:col-span-8">
            <Card>
              <CardHeader title={`${t.name}: version ${t.currentVersion} in use`} subtitle="Saving creates a new version. Letters already produced keep the wording they were made with." />
              <CardBody className="space-y-3">
                <input className="input" aria-label="Subject" value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} />
                <textarea className="input min-h-[360px] font-mono text-sm" aria-label="Wording" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
                <input className="input" placeholder="Why the wording is changing (required)" value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
                <Button disabled={save.isPending || draft.reason.trim().length < 5} onClick={() => save.mutate()}>Save as new version</Button>
              </CardBody>
            </Card>
            {shown && (
              <Card>
                <CardHeader title={`Version ${shown.version}: ${shown.subject}`} subtitle={`${shown.createdByName ?? ''}, ${formatDate(shown.createdAt)}. ${shown.reason}`} action={<Button size="sm" variant="ghost" onClick={() => setViewVersion(null)}>Close</Button>} />
                <CardBody><pre className="whitespace-pre-wrap font-sans text-sm">{shown.body}</pre></CardBody>
              </Card>
            )}
          </div>
          <div className="col-span-12 space-y-6 xl:col-span-4">
            <Card>
              <CardHeader title="Placeholders" subtitle="Type them in double braces, for example {{payer.name}}" />
              <CardBody className="space-y-1 text-sm">
                {Object.entries(q.data?.placeholders ?? {}).map(([k, v]) => <div key={k}><code className="text-primary">{`{{${k}}}`}</code> <span className="text-dark-5">{v}</span></div>)}
              </CardBody>
            </Card>
            <Card>
              <CardHeader title="Version history" />
              <div className="mt-4">
                <Table>
                  <THead><tr><TH>Version</TH><TH>Changed by</TH><TH>Reason</TH></tr></THead>
                  <tbody>
                    {t.versions.map((v) => (
                      <TR key={v.id}>
                        <TD><button className="text-primary" onClick={() => setViewVersion(v.version)}>v{v.version}</button></TD>
                        <TD>{v.createdByName}<div className="text-xs text-dark-5">{formatDate(v.createdAt)}</div></TD>
                        <TD className="max-w-[160px] truncate" title={v.reason}>{v.reason}</TD>
                      </TR>
                    ))}
                  </tbody>
                </Table>
              </div>
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
