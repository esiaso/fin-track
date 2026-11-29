/**
 * Cash forecast: weekly buckets of expected receipts and payments rolled forward from today's cash per GL.
 * Items already past their expected date land in the first week (they are still expected, just late);
 * items beyond the horizon are reported separately so nothing silently drops out.
 */
import Decimal from 'decimal.js';

export type FlowDirection = 'IN' | 'OUT';
export interface ForecastFlow {
  date: string; // expected cash date, ISO
  amount: string; // positive
  direction: FlowDirection;
  category: string; // e.g. AR_PAYER, AP_SUPPLIERS, PAYROLL_NET, STATUTORY, DOCTORS, MANUAL
  ref?: string;
}
export interface ForecastWeek {
  week: number;
  from: string;
  to: string;
  inflows: Record<string, string>;
  outflows: Record<string, string>;
  totalIn: string;
  totalOut: string;
  net: string;
  opening: string;
  closing: string;
}

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const DAY = 86_400_000;

/** Weeks start on asOf and run 7 days each. */
export function buildForecast(asOf: string, weeks: number, opening: string, flows: ForecastFlow[]) {
  const start = Date.parse(asOf + 'T00:00:00Z');
  const out: ForecastWeek[] = [];
  const acc = Array.from({ length: weeks }, () => ({ inflows: new Map<string, Decimal>(), outflows: new Map<string, Decimal>() }));
  const beyond = { inflows: new Map<string, Decimal>(), outflows: new Map<string, Decimal>() };
  const add = (m: Map<string, Decimal>, k: string, v: Decimal) => m.set(k, (m.get(k) ?? new Decimal(0)).plus(v));
  for (const f of flows) {
    const amt = new Decimal(f.amount);
    if (amt.isZero()) continue;
    const t = Date.parse(f.date + 'T00:00:00Z');
    const w = Math.max(0, Math.floor((t - start) / (7 * DAY)));
    const target = w < weeks ? acc[w] : beyond;
    add(f.direction === 'IN' ? target.inflows : target.outflows, f.category, amt);
  }
  const sum = (m: Map<string, Decimal>) => [...m.values()].reduce((s, v) => s.plus(v), new Decimal(0));
  const obj = (m: Map<string, Decimal>) => Object.fromEntries([...m.entries()].sort().map(([k, v]) => [k, v.toFixed(4)]));
  let bal = new Decimal(opening);
  let minClosing = bal;
  let minWeek = 0;
  acc.forEach((a, i) => {
    const tin = sum(a.inflows);
    const tout = sum(a.outflows);
    const openingW = bal;
    bal = bal.plus(tin).minus(tout);
    if (bal.lt(minClosing)) { minClosing = bal; minWeek = i + 1; }
    out.push({ week: i + 1, from: iso(start + i * 7 * DAY), to: iso(start + (i * 7 + 6) * DAY), inflows: obj(a.inflows), outflows: obj(a.outflows), totalIn: tin.toFixed(4), totalOut: tout.toFixed(4), net: tin.minus(tout).toFixed(4), opening: openingW.toFixed(4), closing: bal.toFixed(4) });
  });
  return {
    asOf,
    opening: new Decimal(opening).toFixed(4),
    weeks: out,
    closing: bal.toFixed(4),
    lowest: { week: minWeek, closing: minClosing.toFixed(4) },
    beyondHorizon: { inflows: obj(beyond.inflows), outflows: obj(beyond.outflows), totalIn: sum(beyond.inflows).toFixed(4), totalOut: sum(beyond.outflows).toFixed(4) },
  };
}

/** Expected receipt date: the later of today and due date shifted by the payer's average delay beyond terms. */
export function expectedReceiptDate(dueDate: string, asOf: string, avgDelayDays: number): string {
  const t = Math.max(Date.parse(dueDate + 'T00:00:00Z') + Math.round(Math.max(0, avgDelayDays)) * DAY, Date.parse(asOf + 'T00:00:00Z'));
  return iso(t);
}
