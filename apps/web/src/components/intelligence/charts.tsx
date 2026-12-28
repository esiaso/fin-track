'use client';

import { useEffect, useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatAmount, formatDate } from '@/lib/utils';
import { monthName } from './shared';

export const compact = (v: number) => { const a = Math.abs(v); return a >= 1e9 ? `${(v / 1e9).toFixed(1)}bn` : a >= 1e6 ? `${(v / 1e6).toFixed(1)}m` : a >= 1000 ? `${Math.round(v / 1000)}k` : String(Math.round(v)); };

/** Two hues checked for colour-blind separation and contrast on the white and the dark card. */
const LIGHT = { a: '#0B65B9', b: '#BE185D', ink: '#6B7280', grid: '#E6EBF1', card: '#FFFFFF', text: '#111928' };
const DARK = { a: '#3B8DE0', b: '#EC4899', ink: '#9CA3AF', grid: '#27303E', card: '#122031', text: '#FFFFFF' };
export function useChartColours() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setDark(root.classList.contains('dark'));
    read();
    const seen = new MutationObserver(read);
    seen.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => seen.disconnect();
  }, []);
  return dark ? DARK : LIGHT;
}
type Colours = ReturnType<typeof useChartColours>;
const axis = (c: Colours) => ({ tickLine: false, axisLine: false, fontSize: 12, tick: { fill: c.ink } });
const tip = (c: Colours) => ({ contentStyle: { background: c.card, border: `1px solid ${c.grid}`, borderRadius: 8, fontSize: 12 }, labelStyle: { color: c.text, fontWeight: 600 }, itemStyle: { color: c.text }, formatter: (v: number) => formatAmount(v.toFixed(2), '') });
const legend = (c: Colours) => ({ iconType: 'circle' as const, wrapperStyle: { fontSize: 12 }, formatter: (v: string) => <span style={{ color: c.ink }}>{v}</span> });

/** Two amounts side by side per month (revenue and expenditure, billed and collected). */
export function MonthlyPair({ rows, names }: { rows: { period: string; a: string; b: string }[]; names: [string, string] }) {
  const c = useChartColours();
  const data = rows.map((r) => ({ period: monthName(r.period), short: monthName(r.period).slice(0, 3), [names[0]]: Number(r.a), [names[1]]: Number(r.b) }));
  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={2}>
        <CartesianGrid vertical={false} stroke={c.grid} />
        <XAxis dataKey="short" {...axis(c)} />
        <YAxis tickFormatter={compact} {...axis(c)} />
        <Tooltip {...tip(c)} labelFormatter={(_, p) => p?.[0]?.payload?.period ?? ''} cursor={{ fill: c.grid, opacity: 0.4 }} />
        <Legend {...legend(c)} />
        <Bar dataKey={names[0]} fill={c.a} radius={[4, 4, 0, 0]} maxBarSize={18} />
        <Bar dataKey={names[1]} fill={c.b} radius={[4, 4, 0, 0]} maxBarSize={18} />
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Closing cash by week: expected, the cautious case, and the lowest balance the hospital allows itself. */
export function LiquidityChart({ weeks, minimum }: { weeks: { week: number; end: string; closing_expected: string; closing_cautious: string | null }[]; minimum: string }) {
  const c = useChartColours();
  const cautious = weeks.some((w) => w.closing_cautious !== null);
  // The label sits on the side of the line that has room for it.
  const below = Math.max(...weeks.map((w) => Number(w.closing_expected))) <= Number(minimum);
  const data = weeks.map((w) => ({ week: `W${w.week}`, end: w.end, Expected: Number(w.closing_expected), ...(cautious ? { 'Cautious case': Number(w.closing_cautious) } : {}) }));
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid vertical={false} stroke={c.grid} />
        <XAxis dataKey="week" {...axis(c)} />
        <YAxis tickFormatter={compact} {...axis(c)} />
        <Tooltip {...tip(c)} labelFormatter={(w, p) => `${w}, to ${formatDate(p?.[0]?.payload?.end)}`} />
        <Legend {...legend(c)} />
        <ReferenceLine y={Number(minimum)} stroke={c.ink} strokeDasharray="4 4" label={{ value: Number(minimum) ? 'Lowest allowed' : 'Zero', position: below ? 'insideTopRight' : 'insideBottomRight', fontSize: 11, fill: c.ink }} />
        <Line dataKey="Expected" stroke={c.a} strokeWidth={2} dot={false} activeDot={{ r: 5 }} />
        {cautious && <Line dataKey="Cautious case" stroke={c.b} strokeWidth={2} strokeDasharray="6 4" dot={false} activeDot={{ r: 5 }} />}
      </LineChart>
    </ResponsiveContainer>
  );
}

const BUCKET_LABEL: Record<string, string> = { current: 'Not yet due', d1_30: '1 to 30 days late', d31_60: '31 to 60 days', d61_90: '61 to 90 days', over_90: 'Over 90 days' };
export function AgeingBars({ buckets, currency }: { buckets: Record<string, string>; currency: string }) {
  const max = Math.max(1, ...Object.values(buckets).map(Number));
  return (
    <dl className="space-y-3">
      {Object.entries(buckets).map(([k, v]) => (
        <div key={k} className="grid grid-cols-[8.5rem_1fr] items-center gap-x-3 text-sm sm:grid-cols-[8.5rem_1fr_9rem]">
          <dt className="text-dark-5 dark:text-dark-6">{BUCKET_LABEL[k] ?? k}</dt>
          <div className="h-3 rounded-r bg-gray-2 dark:bg-white/5"><div className="h-3 rounded-r bg-suite" style={{ width: `${Math.max(0, (Number(v) / max) * 100)}%` }} /></div>
          <dd className="col-start-2 text-dark dark:text-white sm:col-start-3 sm:text-right">{formatAmount(v, currency)}</dd>
        </div>
      ))}
    </dl>
  );
}
