import { d, Decimal } from '@fintrack/shared';

/** An open receivable item that a payer remittance may settle. */
export interface OpenItem {
  id: string;
  invoiceNumber: string;
  sourceLineId: string;
  lineNo: number;
  /** Claims this item is on (any status except CLOSED). */
  claimNumbers: string[];
  open: string;
  onHold?: boolean;
  /** Per claim number: amount the payer approved on this item and has not yet paid. Guides claim-level advice. */
  approvedUnpaid?: Record<string, string>;
}

/** One line of the payer's remittance advice (already net of anything matched earlier). */
export interface AdviceLine {
  lineNo: number;
  invoiceNumber: string;
  sourceLineId?: string | null;
  claimNumber?: string | null;
  amount: string;
}

export interface PlannedAllocation {
  lineNo: number;
  itemId: string;
  amount: string;
}

export type ResidueReason = 'NO_MATCH' | 'CLAIM_MISMATCH' | 'OVERPAYMENT' | 'INSUFFICIENT_FUNDS';
export interface Residue {
  lineNo: number;
  amount: string;
  reason: ResidueReason;
  message: string;
}

/**
 * Plan how a remittance advice settles open items, at invoice-line grain, many-to-many:
 *  - a line-specific advice line (sourceLineId) only touches that invoice line's item;
 *  - an invoice-level advice line is spread across the invoice's open items in line order (FIFO);
 *  - line-specific advice is planned before invoice-level advice so FIFO cannot consume an amount the payer earmarked;
 *  - advice that names an adjudicated claim first pays each line up to what the payer approved on it, so the
 *    rejected part stays open on the right line (for transfer to the patient or write-off), then FIFO for any rest;
 *  - nothing is ever allocated beyond an item's open amount or beyond the cash still unallocated on the remittance;
 *  - whatever cannot be matched is returned as a residue with a reason and stays as unapplied cash.
 * Pure function: no I/O, deterministic, unit-tested.
 */
export function planAllocations(advice: AdviceLine[], items: OpenItem[], available: string): { allocations: PlannedAllocation[]; residues: Residue[] } {
  const remainingOpen = new Map(items.map((i) => [i.id, d(i.open)]));
  let cash = d(available);
  const allocations: PlannedAllocation[] = [];
  const residues: Residue[] = [];

  const ordered = [...advice].sort((a, b) => Number(!a.sourceLineId) - Number(!b.sourceLineId) || a.lineNo - b.lineNo);
  const norm = (s: string) => s.trim().toUpperCase();

  for (const line of ordered) {
    let left = d(line.amount);
    if (left.lte(0)) continue;
    let candidates = items.filter((i) => norm(i.invoiceNumber) === norm(line.invoiceNumber) && !i.onHold);
    if (!candidates.length) {
      residues.push({ lineNo: line.lineNo, amount: left.toFixed(4), reason: 'NO_MATCH', message: `No open payer item for invoice ${line.invoiceNumber}` });
      continue;
    }
    if (line.claimNumber) {
      const onClaim = candidates.filter((i) => i.claimNumbers.map(norm).includes(norm(line.claimNumber!)));
      if (!onClaim.length) {
        residues.push({ lineNo: line.lineNo, amount: left.toFixed(4), reason: 'CLAIM_MISMATCH', message: `Invoice ${line.invoiceNumber} is not on claim ${line.claimNumber}` });
        continue;
      }
      candidates = onClaim;
    }
    if (line.sourceLineId) {
      candidates = candidates.filter((i) => i.sourceLineId === line.sourceLineId);
      if (!candidates.length) {
        residues.push({ lineNo: line.lineNo, amount: left.toFixed(4), reason: 'NO_MATCH', message: `Invoice ${line.invoiceNumber} has no open line ${line.sourceLineId}` });
        continue;
      }
    }
    candidates.sort((a, b) => a.lineNo - b.lineNo || a.id.localeCompare(b.id));
    const claimKey = line.claimNumber ? norm(line.claimNumber) : null;
    const approvedCap = (i: OpenItem) => {
      if (!claimKey || !i.approvedUnpaid) return null;
      const hit = Object.entries(i.approvedUnpaid).find(([k]) => norm(k) === claimKey);
      return hit ? d(hit[1]) : null;
    };
    const passes = claimKey && candidates.some((i) => approvedCap(i) !== null) ? ['approved', 'fifo'] : ['fifo'];
    const planned = new Map<string, PlannedAllocation>();
    for (const pass of passes) {
      for (const item of candidates) {
        if (left.lte(0) || cash.lte(0)) break;
        const open = remainingOpen.get(item.id)!;
        const cap = pass === 'approved' ? Decimal.max(d(0), (approvedCap(item) ?? d(0)).minus(d(planned.get(item.id)?.amount ?? 0))) : open;
        const amt = Decimal.min(left, open, cash, cap);
        if (amt.lte(0)) continue;
        const prev = planned.get(item.id);
        planned.set(item.id, { lineNo: line.lineNo, itemId: item.id, amount: d(prev?.amount ?? 0).plus(amt).toFixed(4) });
        remainingOpen.set(item.id, open.minus(amt));
        left = left.minus(amt);
        cash = cash.minus(amt);
      }
    }
    allocations.push(...planned.values());
    if (left.gt(0)) {
      const noCash = cash.lte(0);
      residues.push({
        lineNo: line.lineNo,
        amount: left.toFixed(4),
        reason: noCash ? 'INSUFFICIENT_FUNDS' : 'OVERPAYMENT',
        message: noCash ? 'Remittance has no unallocated cash left for this line' : `Advice exceeds the open balance of invoice ${line.invoiceNumber}${line.sourceLineId ? ` line ${line.sourceLineId}` : ''}`,
      });
    }
  }
  return { allocations, residues };
}

/** Days past due -> ageing bucket shared by ageing, collections and the provision matrix. */
export const AGEING_BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd91_180', 'd180_plus'] as const;
export type AgeingBucket = (typeof AGEING_BUCKETS)[number];

export function bucketFor(daysPastDue: number): AgeingBucket {
  if (daysPastDue <= 0) return 'current';
  if (daysPastDue <= 30) return 'd1_30';
  if (daysPastDue <= 60) return 'd31_60';
  if (daysPastDue <= 90) return 'd61_90';
  if (daysPastDue <= 180) return 'd91_180';
  return 'd180_plus';
}
