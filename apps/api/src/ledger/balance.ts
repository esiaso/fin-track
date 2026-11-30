import { d, Decimal } from '@fintrack/shared';

export interface BalanceLine {
  currency: string;
  debit: string | Decimal;
  credit: string | Decimal;
  baseDebit?: string | Decimal;
  baseCredit?: string | Decimal;
}

export interface CurrencyBalance {
  currency: string;
  debit: string;
  credit: string;
  difference: string;
}

export interface BalanceResult {
  balanced: boolean;
  byCurrency: CurrencyBalance[];
  base: { debit: string; credit: string; difference: string };
  errors: string[];
}

/**
 * Pure balancing check: a journal balances iff debits = credits for every transaction currency
 * AND in company base currency. A line is single-sided in its own currency, or (an exchange difference) has no
 * transaction-currency amount and a single-sided base amount. Mirrors the DB trigger ft_guard_journals (which is the final authority).
 */
export function checkBalance(lines: BalanceLine[]): BalanceResult {
  const errors: string[] = [];
  if (lines.length < 2) errors.push('A journal needs at least two lines');
  const groups = new Map<string, { dr: Decimal; cr: Decimal }>();
  let baseDr = d(0);
  let baseCr = d(0);
  lines.forEach((l, i) => {
    const dr = d(l.debit);
    const cr = d(l.credit);
    const bdr = d(l.baseDebit ?? l.debit);
    const bcr = d(l.baseCredit ?? l.credit);
    if (dr.isNeg() || cr.isNeg() || bdr.isNeg() || bcr.isNeg()) errors.push(`Line ${i + 1}: amounts must be non-negative`);
    // An exchange-difference line carries no transaction-currency amount, only a one-sided base amount.
    const fxDifference = dr.isZero() && cr.isZero() && bdr.isZero() !== bcr.isZero();
    if (dr.isZero() === cr.isZero() && !fxDifference) errors.push(`Line ${i + 1}: exactly one of debit/credit must be non-zero`);
    const cur = l.currency.toUpperCase();
    const g = groups.get(cur) ?? { dr: d(0), cr: d(0) };
    g.dr = g.dr.plus(dr);
    g.cr = g.cr.plus(cr);
    groups.set(cur, g);
    baseDr = baseDr.plus(bdr);
    baseCr = baseCr.plus(bcr);
  });
  const byCurrency = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, g]) => ({
      currency,
      debit: g.dr.toFixed(4),
      credit: g.cr.toFixed(4),
      difference: g.dr.minus(g.cr).toFixed(4),
    }));
  for (const c of byCurrency) {
    if (!d(c.difference).isZero()) errors.push(`Currency ${c.currency} out of balance by ${c.difference}`);
  }
  const baseDiff = baseDr.minus(baseCr);
  if (!baseDiff.isZero()) errors.push(`Base currency out of balance by ${baseDiff.toFixed(4)}`);
  return {
    balanced: errors.length === 0,
    byCurrency,
    base: { debit: baseDr.toFixed(4), credit: baseCr.toFixed(4), difference: baseDiff.toFixed(4) },
    errors,
  };
}
