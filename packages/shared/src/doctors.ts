import { d, Decimal } from './money';

/**
 * Doctors' professional fee models. Every model is reduced to the same per-line parameters
 * (doctor share, advance percentage, optional guarantee), so one engine computes entitlements.
 */
export const DoctorFeeModel = {
  /** Hospital retains a percentage; doctor may be advanced part of the earned share before collection. */
  RETENTION_ADVANCE: 'RETENTION_ADVANCE',
  /** Doctor receives 100% of what is collected on their fee lines. */
  FULL_COLLECTED: 'FULL_COLLECTED',
  /** Doctor receives a share of what is collected (default). */
  REVENUE_SHARE: 'REVENUE_SHARE',
  /** Doctor receives at least units x rate per period; collections above that are theirs, shortfall is topped up. */
  GUARANTEED_MINIMUM: 'GUARANTEED_MINIMUM',
  /** Revenue share plus an approved pre-collection advance, settled against later collections. */
  HYBRID_ADVANCE: 'HYBRID_ADVANCE',
} as const;
export type DoctorFeeModel = (typeof DoctorFeeModel)[keyof typeof DoctorFeeModel];
export const DEFAULT_DOCTOR_FEE_MODEL: DoctorFeeModel = 'REVENUE_SHARE';

export interface ContractTerms {
  model: DoctorFeeModel;
  sharePct?: string | null;
  retentionPct?: string | null;
  advancePct?: string | null;
  guaranteeUnit?: 'SESSION' | 'PROCEDURE' | null;
  guaranteeRate?: string | null;
}

export interface NormalisedTerms {
  sharePct: Decimal;
  retentionPct: Decimal | null;
  advancePct: Decimal;
  guaranteeUnit: 'SESSION' | 'PROCEDURE' | null;
  guaranteeRate: Decimal | null;
}

const pct = (v: string | null | undefined, name: string, errors: string[]): Decimal | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = d(v);
  if (x.lt(0) || x.gt(1)) errors.push(`${name} must be between 0 and 1`);
  return x;
};

/** Validate contract terms for a model and return the normalised parameters. Returns errors instead of throwing. */
export function normaliseTerms(t: ContractTerms): { terms?: NormalisedTerms; errors: string[] } {
  const errors: string[] = [];
  const share = pct(t.sharePct, 'sharePct', errors);
  const retention = pct(t.retentionPct, 'retentionPct', errors);
  const advance = pct(t.advancePct, 'advancePct', errors);
  const rate = t.guaranteeRate ? d(t.guaranteeRate) : null;
  let out: NormalisedTerms | undefined;
  switch (t.model) {
    case 'RETENTION_ADVANCE':
      if (!retention) errors.push('retentionPct is required for RETENTION_ADVANCE');
      if (share && retention && !share.eq(d(1).minus(retention))) errors.push('sharePct must equal 1 - retentionPct (or be omitted)');
      if (!advance || advance.lte(0)) errors.push('advancePct (> 0) is required for RETENTION_ADVANCE');
      if (retention) out = { sharePct: d(1).minus(retention), retentionPct: retention, advancePct: advance ?? d(0), guaranteeUnit: null, guaranteeRate: null };
      break;
    case 'FULL_COLLECTED':
      if (share && !share.eq(1)) errors.push('FULL_COLLECTED pays 100% of collections; sharePct must be 1 or omitted');
      if (advance && advance.gt(0)) errors.push('FULL_COLLECTED does not allow pre-collection advances');
      out = { sharePct: d(1), retentionPct: d(0), advancePct: d(0), guaranteeUnit: null, guaranteeRate: null };
      break;
    case 'REVENUE_SHARE':
      if (!share) errors.push('sharePct is required for REVENUE_SHARE');
      if (advance && advance.gt(0)) errors.push('REVENUE_SHARE does not allow advances; use HYBRID_ADVANCE');
      if (share) out = { sharePct: share, retentionPct: d(1).minus(share), advancePct: d(0), guaranteeUnit: null, guaranteeRate: null };
      break;
    case 'GUARANTEED_MINIMUM':
      if (!share) errors.push('sharePct is required for GUARANTEED_MINIMUM');
      if (!t.guaranteeUnit) errors.push('guaranteeUnit (SESSION or PROCEDURE) is required for GUARANTEED_MINIMUM');
      if (!rate || rate.lte(0)) errors.push('guaranteeRate (> 0) is required for GUARANTEED_MINIMUM');
      if (advance && advance.gt(0)) errors.push('GUARANTEED_MINIMUM does not allow advances');
      if (share && t.guaranteeUnit && rate) out = { sharePct: share, retentionPct: d(1).minus(share), advancePct: d(0), guaranteeUnit: t.guaranteeUnit, guaranteeRate: rate };
      break;
    case 'HYBRID_ADVANCE':
      if (!share) errors.push('sharePct is required for HYBRID_ADVANCE');
      if (!advance || advance.lte(0)) errors.push('advancePct (> 0) is required for HYBRID_ADVANCE');
      if (share) out = { sharePct: share, retentionPct: d(1).minus(share), advancePct: advance ?? d(0), guaranteeUnit: null, guaranteeRate: null };
      break;
    default:
      errors.push(`Unknown fee model ${String((t as ContractTerms).model)}`);
  }
  if (t.model !== 'GUARANTEED_MINIMUM' && (t.guaranteeUnit || rate)) errors.push('Guarantee terms apply only to GUARANTEED_MINIMUM');
  return errors.length ? { errors } : { terms: out, errors };
}

export interface LineFigures {
  sharePct: Decimal;
  advancePct: Decimal;
  /** Line amount less credit notes. */
  billed: Decimal;
  /** Cash actually matched to this line (sum of settled amounts on its receivable items). */
  collected: Decimal;
  writtenOff: Decimal;
  /** Pre-collection advance allocated to this line. */
  allocated: Decimal;
  /** Accrued amount when the advance was (last) allocated. */
  recoveryBase: Decimal;
  /** No further collection is possible (receivable closed) or the line was reversed. */
  closed: boolean;
}

export interface LineTargets {
  /** Doctor's share of billed (memo: what the doctor would earn if everything were collected). */
  earned: Decimal;
  /** Doctor's share of collections: the payable to recognise. */
  accrued: Decimal;
  /** Doctor's share that can still be collected. */
  uncollectedShare: Decimal;
  /** Advance recovered from the doctor's fund. */
  recovered: Decimal;
  /** Remaining hospital exposure on the line (allocated - recovered). */
  exposure: Decimal;
  /** Further pre-collection advance this line can still support. */
  advanceCapacity: Decimal;
}

const r4 = (x: Decimal) => x.toDecimalPlaces(4, Decimal.ROUND_HALF_EVEN);
const clamp = (x: Decimal, lo: Decimal, hi: Decimal) => Decimal.max(lo, Decimal.min(hi, x));

/**
 * Entitlement engine for one fee line. Collection-backed: accrual = share x collected.
 * An advance pre-pays part of the doctor's share and is recovered from the first collections after it was made:
 * recovered = clamp(accrued - recoveryBase, 0, allocated). When the line closes (fully collected, written off,
 * credited or reversed) anything still outstanding is recovered from the fund: the doctor bears collection risk.
 * Capacity: what the doctor has received from the line (accrued + exposure) never exceeds advancePct x collectible share.
 */
export function lineTargets(f: LineFigures): LineTargets {
  const earned = r4(f.sharePct.times(f.billed));
  const accrued = r4(f.sharePct.times(f.collected));
  const collectibleShare = r4(f.sharePct.times(Decimal.max(0, f.billed.minus(f.writtenOff))));
  const uncollectedShare = f.closed ? d(0) : Decimal.max(0, collectibleShare.minus(accrued));
  const recovered = f.closed ? f.allocated : clamp(accrued.minus(f.recoveryBase), d(0), f.allocated);
  const exposure = f.allocated.minus(recovered);
  const advanceCapacity = f.closed ? d(0) : Decimal.max(0, r4(f.advancePct.times(collectibleShare)).minus(accrued).minus(exposure));
  return { earned, accrued, uncollectedShare, recovered: r4(recovered), exposure: r4(exposure), advanceCapacity };
}

/**
 * Guarantee top-up recovery, tracked per top-up over the period's lines (the hospital bears collection risk):
 * recovered = clamp(periodAccrued - baseAccrued, 0, amount - released). Once every line of the period is closed,
 * whatever is still unrecovered is released to expense.
 */
export function guaranteeRecovery(g: { amount: Decimal; released: Decimal; baseAccrued: Decimal; periodAccrued: Decimal; allClosed: boolean }) {
  const recovered = r4(clamp(g.periodAccrued.minus(g.baseAccrued), d(0), g.amount.minus(g.released)));
  const released = g.allClosed ? g.amount.minus(recovered) : g.released;
  return { recovered, released: r4(released), exposure: r4(g.amount.minus(recovered).minus(released)) };
}

/** Guaranteed minimum for a period: units (distinct service dates for SESSION, lines for PROCEDURE) x rate. */
export function guaranteeUnits(unit: 'SESSION' | 'PROCEDURE', lines: { invoiceDate: string }[]): number {
  return unit === 'SESSION' ? new Set(lines.map((l) => l.invoiceDate)).size : lines.length;
}

/** Top-up = guarantee - what the doctor already received for the period's lines (accruals + earlier top-ups), floored at 0. */
export function guaranteeTopUp(guarantee: Decimal, periodAccrued: Decimal, priorTopUps: Decimal): Decimal {
  return r4(Decimal.max(0, guarantee.minus(periodAccrued).minus(priorTopUps)));
}

