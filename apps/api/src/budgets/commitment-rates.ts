import { positionFigures } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { approvedRateOn } from '../ledger/fx-rates.service';
import { approvedBudgetFor, voteHeadFigures } from './budgets-common';

/**
 * Booking rate for a commitment (A-BUD-12): 1 in the base currency, otherwise the latest approved rate on or before
 * its commit date (within the maximum rate age). Null while there is none.
 */
export async function commitmentRate(tx: Tx, companyId: string, currency: string, commitDate: Date) {
  try {
    const r = await approvedRateOn(tx, companyId, currency, commitDate.toISOString().slice(0, 10));
    return { fxRate: r.rate.toFixed(10), fxRateDate: r.rateDate ? new Date(r.rateDate) : null };
  } catch (e) {
    if (e instanceof DomainError && e.code === 'FX_RATE_MISSING') return null;
    throw e;
  }
}

/** Give open commitments that are still waiting for a rate their booking rate. Returns the ids converted. */
export async function convertWaitingCommitments(tx: Tx, companyId: string, currency?: string) {
  const rows = await tx.commitment.findMany({ where: { companyId, fxRate: null, status: 'OPEN', ...(currency ? { currency } : {}) }, select: { id: true, currency: true, commitDate: true } });
  const done: string[] = [];
  for (const c of rows) {
    const r = await commitmentRate(tx, companyId, c.currency, c.commitDate);
    if (!r) continue;
    await tx.commitment.update({ where: { id: c.id }, data: r });
    done.push(c.id);
  }
  return done;
}

/**
 * Flag commitments that increased the encumbrance: unmapped vote head, foreign currency with no approved rate yet,
 * no approved budget for the date, or the vote head now over its current appropriation. Callers hold the budget lock.
 */
export async function flagCommitmentExceptions(tx: Tx, audit: AuditService, companyId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx.commitment.findMany({ where: { id: { in: ids } } });
  for (const c of rows) {
    let ex: string | null = null;
    let rate = c.fxRate;
    if (c.status === 'OPEN' && rate === null) {
      const r = await commitmentRate(tx, companyId, c.currency, c.commitDate);
      if (r) {
        await tx.commitment.update({ where: { id: c.id }, data: r });
        rate = r.fxRate as unknown as typeof rate;
      }
    }
    const budget = await approvedBudgetFor(tx, companyId, c.commitDate);
    if (c.status !== 'OPEN') ex = null; // nothing left encumbered: nothing to flag
    else if (!c.voteHeadId) ex = 'UNMAPPED';
    else if (rate === null) ex = 'FOREIGN_CURRENCY';
    else if (!budget) ex = 'NO_BUDGET';
    else {
      const [f] = await voteHeadFigures(tx, budget, [c.voteHeadId]);
      if (f && positionFigures(f).available.lt(0)) ex = 'OVER_BUDGET';
    }
    if (ex !== c.exception) {
      await tx.commitment.update({ where: { id: c.id }, data: { exception: ex, exceptionAckBy: null, exceptionAckAt: null } });
      if (ex) await audit.record(tx, { action: 'BUDGET_EXCEPTION', entityType: 'bg_commitment', entityId: c.id, companyId, data: { exception: ex, documentNo: c.documentNo, amount: c.amount.toString(), currency: c.currency } });
    }
  }
}
