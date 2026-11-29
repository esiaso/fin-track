import { d, Decimal } from './money';

/**
 * Vote-head allocation engine. Allocations earmark verified receipts (cash already matched to invoice lines) to
 * vote heads. They are memo figures: never a bank transfer, never an expense and never an appropriation.
 *
 * Order of application (each step only sees what earlier steps left):
 *   1. Restricted rules (payer and/or service line), by priority. A restricted PERCENTAGE takes pct x the matching
 *      receipts as they arrived in the run.
 *   2. Unrestricted FIXED (fixed amount per run) and PRIORITY (fill the vote head's unfunded appropriation, or up
 *      to its cap) rules, by priority.
 *   3. Unrestricted PERCENTAGE rules split what is left after step 2.
 *   4. Anything still left is UNALLOCATED; a person may assign it with MANUAL lines before approval.
 */
export type RuleMethod = 'PERCENTAGE' | 'FIXED' | 'PRIORITY';

export interface AllocSlice {
  /** Stable key, e.g. facility|payer|serviceLine. */
  key: string;
  facilityId: string;
  payerId: string | null;
  serviceLine: string;
  amount: Decimal;
}

export interface AllocRule {
  id: string;
  voteHeadId: string;
  method: RuleMethod;
  priority: number;
  pct?: Decimal | null;
  cap?: Decimal | null;
  payerId?: string | null;
  serviceLine?: string | null;
  facilityId?: string | null;
  /** PRIORITY only: unfunded appropriation (current appropriation - allocated to date). null = unlimited. */
  need?: Decimal | null;
}

export interface AllocLine {
  ruleId: string;
  voteHeadId: string;
  method: RuleMethod;
  sliceKey: string;
  amount: Decimal;
}

export interface AllocResult {
  lines: AllocLine[];
  /** Per slice, what no rule took. */
  unallocated: Map<string, Decimal>;
  total: Decimal;
  allocated: Decimal;
  unallocatedTotal: Decimal;
}

const UNIT = d('0.0001');
const ZERO = d(0);
const r2 = (x: Decimal) => x.toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
const floor4 = (x: Decimal) => x.toDecimalPlaces(4, Decimal.ROUND_DOWN);

export const isRestricted = (r: Pick<AllocRule, 'payerId' | 'serviceLine'>) => !!(r.payerId || r.serviceLine);

const matches = (r: AllocRule, s: AllocSlice) =>
  (!r.payerId || r.payerId === s.payerId) && (!r.serviceLine || r.serviceLine === s.serviceLine) && (!r.facilityId || r.facilityId === s.facilityId);

/**
 * Split `total` across weights in proportion, at 4dp, so that the parts sum to `total` exactly and no part exceeds
 * its weight's share by more than one unit. Weights must be positive. Signs follow `total`.
 */
export function prorate(total: Decimal, weights: { key: string; weight: Decimal }[]): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  const W = weights.reduce((a, w) => a.plus(w.weight), ZERO);
  if (!weights.length || W.lte(0) || total.isZero()) {
    for (const w of weights) out.set(w.key, ZERO);
    return out;
  }
  const neg = total.lt(0);
  const T = total.abs();
  let used = ZERO;
  for (const w of weights) {
    const part = floor4(T.times(w.weight).div(W));
    out.set(w.key, part);
    used = used.plus(part);
  }
  // Residual (< n units) to the largest weights first.
  let residual = T.minus(used);
  const order = [...weights].sort((a, b) => b.weight.comparedTo(a.weight) || a.key.localeCompare(b.key));
  for (let i = 0; residual.gt(0); i = (i + 1) % order.length) {
    const k = order[i].key;
    out.set(k, out.get(k)!.plus(UNIT));
    residual = residual.minus(UNIT);
  }
  if (neg) for (const [k, v] of out) out.set(k, v.neg());
  return out;
}

/** Validate a rule set. Returns human-readable errors (empty = valid). */
export function validateRules(rules: AllocRule[]): string[] {
  const errors: string[] = [];
  for (const r of rules) {
    if (r.method === 'PERCENTAGE' && (!r.pct || r.pct.lte(0) || r.pct.gt(1))) errors.push(`Rule ${r.id}: percentage must be in (0, 1]`);
    if (r.method === 'FIXED' && (!r.cap || r.cap.lte(0))) errors.push(`Rule ${r.id}: a fixed rule needs a positive amount`);
    if (r.cap && r.cap.lte(0)) errors.push(`Rule ${r.id}: cap must be positive`);
  }
  // Unrestricted percentages that can apply to the same receipts must not exceed 100%.
  const pctRules = rules.filter((r) => r.method === 'PERCENTAGE' && !isRestricted(r));
  const facilities = new Set<string | null>([null, ...pctRules.map((r) => r.facilityId ?? null)]);
  for (const f of facilities) {
    const sum = pctRules.filter((r) => !r.facilityId || (f !== null && r.facilityId === f)).reduce((a, r) => a.plus(r.pct ?? 0), ZERO);
    if (sum.gt(1)) errors.push(`Unrestricted percentage rules${f ? ` for facility ${f}` : ''} add up to ${sum.times(100).toFixed(2)}% (max 100%)`);
  }
  return errors;
}

const byPriority = (a: AllocRule, b: AllocRule) => a.priority - b.priority || a.id.localeCompare(b.id);

export function allocateReceipts(slices: AllocSlice[], rules: AllocRule[]): AllocResult {
  const errors = validateRules(rules);
  if (errors.length) throw new Error(errors.join('; '));
  const remaining = new Map(slices.map((s) => [s.key, s.amount]));
  const original = new Map(slices.map((s) => [s.key, s.amount]));
  const acc = new Map<string, AllocLine>();
  const add = (r: AllocRule, sliceKey: string, amt: Decimal) => {
    if (amt.lte(0)) return;
    remaining.set(sliceKey, remaining.get(sliceKey)!.minus(amt));
    const k = `${r.id}|${sliceKey}`;
    const cur = acc.get(k);
    if (cur) cur.amount = cur.amount.plus(amt);
    else acc.set(k, { ruleId: r.id, voteHeadId: r.voteHeadId, method: r.method, sliceKey, amount: amt });
  };

  // PRIORITY rules on the same vote head share its unfunded need.
  const needLeft = new Map<string, Decimal>();
  const takeAmount = (r: AllocRule, eligible: AllocSlice[]) => {
    const pool = eligible.reduce((a, s) => a.plus(remaining.get(s.key)!), ZERO);
    if (pool.lte(0)) return;
    let want = pool;
    if (r.cap) want = Decimal.min(want, r.cap);
    const need = r.method === 'PRIORITY' && r.need !== undefined && r.need !== null ? (needLeft.get(r.voteHeadId) ?? Decimal.max(r.need, ZERO)) : null;
    if (need) want = Decimal.min(want, need);
    if (want.lt(pool)) want = r2(want);
    if (want.lte(0)) return;
    const parts = prorate(want, eligible.filter((s) => remaining.get(s.key)!.gt(0)).map((s) => ({ key: s.key, weight: remaining.get(s.key)! })));
    let taken = ZERO;
    for (const [k, v] of parts) {
      const amt = Decimal.min(v, remaining.get(k)!);
      add(r, k, amt);
      taken = taken.plus(amt);
    }
    if (need) needLeft.set(r.voteHeadId, need.minus(taken));
  };

  const takePct = (r: AllocRule, eligible: AllocSlice[], base: Map<string, Decimal>) => {
    for (const s of eligible) {
      const amt = Decimal.min(r2(r.pct!.times(base.get(s.key)!)), remaining.get(s.key)!);
      add(r, s.key, amt);
    }
  };

  // 1. restricted
  for (const r of rules.filter(isRestricted).sort(byPriority)) {
    const eligible = slices.filter((s) => matches(r, s));
    if (r.method === 'PERCENTAGE') takePct(r, eligible, original);
    else takeAmount(r, eligible);
  }
  // 2. unrestricted fixed / priority
  for (const r of rules.filter((x) => !isRestricted(x) && x.method !== 'PERCENTAGE').sort(byPriority)) {
    takeAmount(r, slices.filter((s) => matches(r, s)));
  }
  // 3. unrestricted percentages split what is left
  const snapshot = new Map(remaining);
  for (const r of rules.filter((x) => !isRestricted(x) && x.method === 'PERCENTAGE').sort(byPriority)) {
    takePct(r, slices.filter((s) => matches(r, s)), snapshot);
  }

  const lines = [...acc.values()].sort((a, b) => a.sliceKey.localeCompare(b.sliceKey) || a.ruleId.localeCompare(b.ruleId));
  const total = slices.reduce((a, s) => a.plus(s.amount), ZERO);
  const allocated = lines.reduce((a, l) => a.plus(l.amount), ZERO);
  return { lines, unallocated: remaining, total, allocated, unallocatedTotal: total.minus(allocated) };
}

/**
 * Budget position of one vote head. Appropriation, pre-commitments (requisitions), commitments (POs),
 * received-not-invoiced and GL actuals are separate figures; available is what remains to commit.
 */
export interface VoteHeadPosition {
  original: Decimal;
  revisions: Decimal;
  preCommitted: Decimal;
  committed: Decimal;
  receivedNotInvoiced: Decimal;
  actual: Decimal;
}

export function positionFigures(p: VoteHeadPosition) {
  const current = p.original.plus(p.revisions);
  const consumed = p.preCommitted.plus(p.committed).plus(p.receivedNotInvoiced).plus(p.actual);
  const available = current.minus(consumed);
  const utilisation = current.gt(0) ? consumed.div(current) : null;
  return { current, consumed, available, utilisation };
}

/**
 * Commitment target for one PO line, net of recoverable VAT. Goods are relieved when received (GRN),
 * services when invoiced. Whatever is received but not yet invoiced is tracked separately so that available
 * budget never double-counts or drops it between GRN and invoice.
 */
export function poLineCommitment(input: { ordered: Decimal; goodsReceived: Decimal; invoiced: Decimal; manualRelease: Decimal; closed: boolean }) {
  const amount = Decimal.max(input.ordered, ZERO);
  const consumed = Decimal.max(input.goodsReceived, input.invoiced, ZERO);
  const relieved = Decimal.min(amount, consumed);
  const openBeforeRelease = amount.minus(relieved);
  const released = input.closed ? openBeforeRelease : Decimal.min(Decimal.max(input.manualRelease, ZERO), openBeforeRelease);
  const receivedNotInvoiced = Decimal.max(Decimal.min(amount, input.goodsReceived).minus(Decimal.max(input.invoiced, ZERO)), ZERO);
  return { amount, relieved, released, open: amount.minus(relieved).minus(released), receivedNotInvoiced };
}
