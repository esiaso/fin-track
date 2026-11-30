import Decimal from 'decimal.js';
import { d, DecimalLike } from './money';

/**
 * Foreign exchange helpers. A rate is the number of base-currency units for one unit of the foreign currency
 * (e.g. USD 1 = KES 129.25 -> 129.25). Base amounts are stored to 4 dp; exchange differences are rounded to cents.
 */

export const RATE_PATTERN = /^\d{1,10}(\.\d{1,10})?$/;
export const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** Foreign amount converted at a rate, to storage scale (4 dp). */
export function toBase(amount: DecimalLike, rate: DecimalLike): Decimal {
  return d(amount).mul(d(rate)).toDecimalPlaces(4, Decimal.ROUND_HALF_EVEN);
}

/**
 * Unrealised difference for one balance: (foreign balance x closing rate) - base balance as booked, in cents.
 * Positive means the balance is now worth more in base currency (a gain on an asset, a loss on a liability).
 */
export function revaluationDifference(foreignBalance: DecimalLike, bookBase: DecimalLike, closingRate: DecimalLike) {
  const revalued = d(foreignBalance).mul(d(closingRate)).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
  const difference = revalued.minus(d(bookBase)).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
  return { revalued, difference };
}

/**
 * Realised difference when an item booked at `bookedRate` is settled at `settledRate`, seen from the settling side:
 * positive = gain for a receivable (more base cash than was booked), loss for a payable.
 */
export function realisedDifference(amount: DecimalLike, bookedRate: DecimalLike, settledRate: DecimalLike): Decimal {
  return toBase(amount, settledRate).minus(toBase(amount, bookedRate));
}

export interface RateRow {
  line: number;
  rateDate: string;
  currency: string;
  rate: string;
}

/**
 * Parse a daily-rates CSV: one rate per row with a date, a currency and a mean (or rate) column, in any order,
 * e.g. the Central Bank of Kenya indicative rates download ("Date, Currency, Mean") or "date,currency,rate".
 * Dates may be YYYY-MM-DD or DD/MM/YYYY. Currency labels like "US DOLLAR" are mapped to ISO codes.
 */
export function parseRatesCsv(text: string): { rows: RateRow[]; errors: string[] } {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  const errors: string[] = [];
  const rows: RateRow[] = [];
  if (!lines.length) return { rows, errors: ['The file is empty'] };
  const head = splitCsv(lines[0]).map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const di = col('date', 'rate date', 'value date');
  const ci = col('currency', 'ccy', 'code');
  const ri = col('mean', 'rate', 'mid');
  if (di < 0 || ci < 0 || ri < 0) return { rows, errors: ['Header must name a date, a currency and a rate (or mean) column'] };
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsv(lines[i]);
    const rateDate = normDate(cells[di] ?? '');
    const currency = normCurrency(cells[ci] ?? '');
    const raw = (cells[ri] ?? '').replace(/,/g, '').trim();
    if (!rateDate) errors.push(`Line ${i + 1}: unreadable date "${cells[di] ?? ''}"`);
    else if (!currency) errors.push(`Line ${i + 1}: unknown currency "${cells[ci] ?? ''}"`);
    else if (!RATE_PATTERN.test(raw) || d(raw).lte(0)) errors.push(`Line ${i + 1}: rate "${raw}" is not a positive number`);
    else rows.push({ line: i + 1, rateDate, currency, rate: d(raw).toFixed() });
  }
  return { rows, errors };
}

const CURRENCY_NAMES: Record<string, string> = {
  'US DOLLAR': 'USD', 'USD': 'USD', 'EURO': 'EUR', 'EUR': 'EUR', 'STERLING POUND': 'GBP', 'POUND STERLING': 'GBP', 'GBP': 'GBP',
  'UGANDA SHILLING': 'UGX', 'USHS': 'UGX', 'UGX': 'UGX', 'TANZANIA SHILLING': 'TZS', 'TSHS': 'TZS', 'TZS': 'TZS',
  'RWANDA FRANC': 'RWF', 'RWF': 'RWF', 'SOUTH AFRICAN RAND': 'ZAR', 'ZAR': 'ZAR', 'INDIAN RUPEE': 'INR', 'INR': 'INR',
  'UAE DIRHAM': 'AED', 'AED': 'AED', 'CHINESE YUAN': 'CNY', 'CNY': 'CNY',
};

function normCurrency(v: string): string | null {
  const k = v.trim().toUpperCase().replace(/\s+/g, ' ');
  if (CURRENCY_NAMES[k]) return CURRENCY_NAMES[k];
  return CURRENCY_PATTERN.test(k) ? k : null;
}

function normDate(v: string): string | null {
  const s = v.trim();
  let y: number, m: number, dd: number;
  let mt = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (mt) [y, m, dd] = [+mt[1], +mt[2], +mt[3]];
  else if ((mt = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) [dd, m, y] = [+mt[1], +mt[2], +mt[3]];
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, dd));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== dd) return null;
  return dt.toISOString().slice(0, 10);
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}
