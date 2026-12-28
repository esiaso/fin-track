'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Clock3, Gauge } from 'lucide-react';
import { api, Company, FopCatalogue, FopRag, FopRegisterLine, fopValue } from '@/lib/api';
import { useCompany } from '@/lib/company';
import { Card, CardHeader } from '@/components/ui/card';
import { Stat } from '@/components/ui/stat';
import { StatusBadge } from '@/components/ui/badge';
import { Table, THead, TH, TR, TD, EmptyRow } from '@/components/ui/table';
import { ErrorNotice } from '@/components/ui/notice';
import { PageTitle } from '@/components/page-title';
import { ExportButtons } from '@/components/export-buttons';

const RAG_DOT: Record<string, string> = { GREEN: 'bg-green', AMBER: 'bg-amber', RED: 'bg-red' };
const ragLabel = (r: FopRag | null | undefined) => (r === 'NO_TARGET' ? 'No target' : r === 'NO_DATA' ? 'No data' : r ?? '—');

/** Small strip of coloured dots for the last frozen periods, oldest first. */
function Trend({ points }: { points: FopRegisterLine['trend'] }) {
  return (
    <div className="flex items-center gap-1" aria-label="Trend">
      {points.map((p) => <span key={p.periodKey} title={`${p.periodKey}: ${p.value ?? 'not frozen'}`} className={`h-2.5 w-2.5 rounded-full ${p.rag ? RAG_DOT[p.rag] ?? 'bg-gray-3 dark:bg-white/20' : 'bg-gray-2 dark:bg-white/10'}`} />)}
    </div>
  );
}

export default function FopRegister() {
  const { companyId } = useCompany();
  const enabled = !!companyId;
  const [facilityId, setFacilityId] = useState('');
  const companies = useQuery({ queryKey: ['companies'], queryFn: () => api<Company[]>('/companies') });
  const cat = useQuery({ queryKey: ['fop-catalogue'], queryFn: () => api<FopCatalogue>('/fop/catalogue') });
  const reg = useQuery({ queryKey: ['fop-register', companyId, facilityId], enabled, queryFn: () => api<{ asOf: string; kpis: FopRegisterLine[] }>(`/fop/register?companyId=${companyId}${facilityId ? `&facilityId=${facilityId}` : ''}`) });
  const facilities = companies.data?.find((c) => c.id === companyId)?.facilities ?? [];
  const lines = reg.data?.kpis ?? [];
  const counts = useMemo(() => {
    const c = { GREEN: 0, AMBER: 0, RED: 0, awaiting: 0 };
    for (const l of lines) {
      const r = l.previous?.rag;
      if (l.current?.status === 'AWAITING') c.awaiting++;
      else if (r === 'GREEN' || r === 'AMBER' || r === 'RED') c[r]++;
    }
    return c;
  }, [lines]);
  const areas = cat.data?.areas ?? [];

  return (
    <>
      <PageTitle title="Finance operations KPIs" crumbs={[{ label: 'Performance' }, { label: 'Finance operations KPIs' }]} action={<ExportButtons section="FOP_KPIS" params={{ facilityId: facilityId || undefined }} />} />
      {reg.error || cat.error ? <div className="mb-4"><ErrorNotice error={reg.error ?? cat.error} /></div> : null}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4 2xl:gap-7">
        <Stat icon={CheckCircle2} tone="#22AD5C" label="On target (last period)" value={String(counts.GREEN)} hint="green: meets the approved target" />
        <Stat icon={Gauge} tone="#FF9C55" label="Close to target" value={String(counts.AMBER)} hint="amber: within the amber band" />
        <Stat icon={AlertTriangle} tone="#F23030" label="Off target" value={String(counts.RED)} hint="red: beyond the amber band" />
        <Stat icon={Clock3} tone="#0B65B9" label="Awaiting data" value={String(counts.awaiting)} hint="need CliniTrack, SupplyTrack or a later increment" />
      </div>

      <Card className="mt-4 2xl:mt-7">
        <CardHeader
          title="Register"
          subtitle="The last completed period (frozen once past its grace days) and the current period so far. Open a KPI for the records behind it."
          action={<select className="input h-9 w-auto" value={facilityId} onChange={(e) => setFacilityId(e.target.value)} aria-label="Facility"><option value="">All facilities</option>{facilities.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}</select>}
        />
        <div className="mt-4">
          <Table>
            <THead><tr><TH>KPI</TH><TH>Owner</TH><TH>Target</TH><TH>Last period</TH><TH>This period</TH><TH>Trend</TH><TH /></tr></THead>
            <tbody>
              {areas.map((a) => {
                const rows = lines.filter((l) => l.definition.area === a.area);
                if (!rows.length) return null;
                return [
                  <TR key={`area-${a.area}`} data-subsection={`${a.area}. ${a.name}`}><TD colSpan={7} className="bg-gray-1 py-2 text-xs font-semibold uppercase tracking-wide dark:bg-white/[0.03]">{a.area}. {a.name}</TD></TR>,
                  ...rows.map((l) => {
                    const k = l.definition;
                    return (
                      <TR key={k.code}>
                        <TD className="max-w-[320px] whitespace-normal"><span className="font-medium">{k.ref} {k.name}</span><div className="text-xs">{l.frequency.toLowerCase().replace('_', '-')}{!k.facilityScoped && ' · whole company'}</div></TD>
                        <TD className="whitespace-normal">{l.owner?.name ?? <span className="text-amber">Not named</span>}<div className="text-xs">{k.ownerRoleLabel}</div></TD>
                        <TD>{l.current?.target ? `${k.direction === 'LOWER' ? '≤' : '≥'} ${fopValue(l.current.target, k.unit)}` : <span className="text-xs">not approved</span>}{l.pendingTargets > 0 && <div className="text-xs text-amber">{l.pendingTargets} awaiting approval</div>}</TD>
                        <TD>{!l.applies ? <span className="text-xs">company only</span> : l.previous?.status === 'AWAITING' ? '—' : <><span className="font-semibold">{fopValue(l.previous?.value, k.unit)}</span> <StatusBadge status={l.previous?.rag ?? 'NO_DATA'} label={ragLabel(l.previous?.rag)} className="ml-1" /><div className="text-xs">{l.previous?.periodKey}{l.previous?.frozen ? ' · frozen' : ''}</div></>}</TD>
                        <TD>{!l.applies ? '' : l.current?.status === 'AWAITING' ? <StatusBadge status="AWAITING" label="Awaiting data" /> : <><span>{fopValue(l.current?.value, k.unit)}</span> <StatusBadge status={l.current?.rag ?? 'NO_DATA'} label={ragLabel(l.current?.rag)} className="ml-1" /><div className="text-xs">{l.current?.periodKey} so far</div></>}</TD>
                        <TD><Trend points={l.trend} /></TD>
                        <TD className="text-right">{l.applies && <Link href={`/fop/${k.code}${facilityId ? `?facilityId=${facilityId}` : ''}`} className="text-sm font-medium text-primary">Open</Link>}</TD>
                      </TR>
                    );
                  }),
                ];
              })}
              {!reg.isLoading && !lines.length && <EmptyRow cols={7}>No KPIs to show. You see the KPIs you own and those for the modules you can read.</EmptyRow>}
            </tbody>
          </Table>
        </div>
      </Card>
    </>
  );
}
