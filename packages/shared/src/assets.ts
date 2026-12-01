import Decimal from 'decimal.js';
import { d, DecimalLike } from './money';

/**
 * Monthly depreciation (A-FA-02). Pure and deterministic, so the run preview, the approval re-check, the close
 * checklist and the asset schedule all agree to the cent.
 *
 * - The first month is charged pro rata by days in service (in service on the 16th of a 30-day month = 15/30).
 * - Straight line spreads what is left to depreciate (cost less residual less accumulated) evenly over the months
 *   of useful life still to run, so a missed month is caught up and an opening balance from a previous system is
 *   depreciated over the remaining life.
 * - Reducing balance charges the annual rate / 12 on the carrying amount (cost less accumulated).
 * - Neither method goes below the residual value; the last month of the useful life takes whatever is left.
 * - Each month is rounded to the cent (half up).
 */
export type DepreciationMethodCode = 'STRAIGHT_LINE' | 'REDUCING_BALANCE';

export interface DepreciableAsset {
  cost: DecimalLike;
  residualValue: DecimalLike;
  method: DepreciationMethodCode;
  usefulLifeMonths: number;
  annualRate?: DecimalLike | null;
  /** YYYY-MM-DD */
  inServiceDate: string;
  accumulated: DecimalLike;
  /** Last day already depreciated (YYYY-MM-DD), or null. */
  depreciatedTo?: string | null;
}

export interface DepreciationMonth {
  month: string; // YYYY-MM
  from: string;
  to: string;
  amount: string;
  accumulatedAfter: string;
}

const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const monthStart = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}-01`;
const daysIn = (i: number) => new Date(Date.UTC(Math.floor(i / 12), (i % 12) + 1, 0)).getUTCDate();
const monthEnd = (i: number) => `${monthStart(i).slice(0, 8)}${String(daysIn(i)).padStart(2, '0')}`;

/** Last day of the month that `date` falls in. */
export function endOfMonth(date: string): string {
  return monthEnd(monthIndex(date));
}

/** Months charged after `depreciatedTo` up to and including the month of `through` (a month end). */
export function depreciationSchedule(a: DepreciableAsset, through: string): DepreciationMonth[] {
  const life = a.usefulLifeMonths;
  if (!(life > 0)) throw new Error('useful life must be at least one month');
  const cost = d(a.cost);
  const residual = d(a.residualValue);
  const rate = a.method === 'REDUCING_BALANCE' ? d(a.annualRate ?? 0) : null;
  if (rate && !(rate.gt(0) && rate.lt(1))) throw new Error('reducing balance needs an annual rate between 0 and 1');
  const first = monthIndex(a.inServiceDate);
  const firstDays = daysIn(first);
  const f1 = new Decimal(firstDays - Number(a.inServiceDate.slice(8, 10)) + 1).div(firstDays);
  const start = Math.max(first, a.depreciatedTo ? monthIndex(a.depreciatedTo) + 1 : first);
  const last = monthIndex(through);
  let acc = d(a.accumulated);
  const out: DepreciationMonth[] = [];
  for (let m = start; m <= last; m++) {
    const left = cost.minus(residual).minus(acc);
    if (left.lte(0)) break;
    const k = m - first;
    const used = k === 0 ? new Decimal(0) : f1.plus(k - 1);
    const u = k === 0 ? f1 : new Decimal(1);
    const remaining = new Decimal(life).minus(used);
    let charge: Decimal;
    if (remaining.lte(u)) charge = left;
    else if (rate) charge = Decimal.min(left, cost.minus(acc).times(rate).div(12).times(u).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
    else charge = Decimal.min(left, left.times(u).div(remaining).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
    if (charge.lte(0)) continue;
    acc = acc.plus(charge);
    out.push({ month: monthStart(m).slice(0, 7), from: k === 0 ? a.inServiceDate : monthStart(m), to: monthEnd(m), amount: charge.toFixed(2), accumulatedAfter: acc.toFixed(2) });
  }
  return out;
}

/** Net book value after the schedule: what the asset would be carried at. */
export function netBookValue(cost: DecimalLike, accumulated: DecimalLike): string {
  return d(cost).minus(d(accumulated)).toFixed(2);
}
