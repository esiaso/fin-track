import { Prisma } from '@prisma/client';
import { d, Decimal } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';

export { dec, s4, iso, assertApprovalLimit } from '../ap/ap-common';
export { nextDocNo } from '../payroll/payroll-common';

/**
 * Leaves out period-end received-not-invoiced accruals and their reversals (journal alias j): the budget already
 * carries those goods as received-not-invoiced encumbrances, so counting the accrual as actual would double count.
 */
export const NOT_ACCRUAL = Prisma.sql`AND j.source_entity_type IS DISTINCT FROM 'accrual_run'
         AND NOT EXISTS (SELECT 1 FROM journals ao WHERE ao.id = j.reversal_of_id AND ao.source_entity_type = 'accrual_run')`;

/**
 * Serialise budget-changing writes for one company (budget/revision approval, commitment refresh, allocation runs),
 * so availability checks and allocation sources are always computed on committed figures.
 */
export async function lockBudgets(tx: Tx, companyId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'budgets:' + companyId}))`;
}

/** Vote head for a GL account at a facility: the facility-specific mapping wins over the company-wide one. */
export async function voteHeadForAccount(tx: Tx, companyId: string, accountId: string, facilityId: string | null): Promise<string | null> {
  const rows = await tx.$queryRaw<{ vote_head_id: string }[]>`
    SELECT vote_head_id FROM bg_vote_head_accounts
     WHERE company_id = ${companyId}::uuid AND account_id = ${accountId}::uuid
       AND (facility_id IS NULL OR facility_id = ${facilityId}::uuid)
     ORDER BY facility_id NULLS LAST LIMIT 1`;
  return rows[0]?.vote_head_id ?? null;
}

/** expense key -> account (AccountMapping) -> vote head. */
export async function resolveExpenseKey(tx: Tx, companyId: string, expenseKey: string | null | undefined, facilityId: string | null) {
  const key = expenseKey || 'AP_EXPENSE:DEFAULT';
  const map = await tx.accountMapping.findUnique({ where: { companyId_mappingKey: { companyId, mappingKey: key } } });
  if (!map) return { accountId: null, voteHeadId: null };
  return { accountId: map.accountId, voteHeadId: await voteHeadForAccount(tx, companyId, map.accountId, facilityId) };
}

export interface VoteHeadFigures {
  voteHeadId: string;
  original: Decimal;
  revisions: Decimal;
  preCommitted: Decimal;
  committed: Decimal;
  receivedNotInvoiced: Decimal;
  actual: Decimal;
  allocated: Decimal;
}

const num = (v: Prisma.Decimal | string | number | null | undefined) => d(v === null || v === undefined ? '0' : v.toString());

/**
 * Per-vote-head figures for a budget window. Appropriations from the budget; pre-commitments and commitments are the
 * open balances of requisition / PO-line encumbrances dated within the window, converted to the base currency at each commitment's booking rate (A-BUD-12; those still
 * waiting for a rate are left out); actuals are GL
 * (posted and reversed journals, base amounts) on accounts mapped to the vote head; allocations are approved runs.
 */
export async function voteHeadFigures(tx: Tx, budget: { id: string; companyId: string; startDate: Date; endDate: Date; currency: string }, voteHeadIds?: string[]) {
  const filter = voteHeadIds?.length ? Prisma.sql`AND vh.id = ANY(${voteHeadIds}::uuid[])` : Prisma.empty;
  const rows = await tx.$queryRaw<{ id: string; original: string; revised: string; pre: string; com: string; rni: string; actual: string; alloc: string }[]>`
    WITH vh AS (SELECT vh.id FROM bg_vote_heads vh WHERE vh.company_id = ${budget.companyId}::uuid ${filter}),
    bl AS (SELECT vote_head_id, original, revised FROM bg_budget_lines WHERE budget_id = ${budget.id}::uuid),
    cm AS (
      SELECT vote_head_id,
             SUM(CASE WHEN source = 'REQUISITION' THEN ROUND((amount - relieved - released) * fx_rate, 4) ELSE 0 END) AS pre,
             SUM(CASE WHEN source = 'PO_LINE' THEN ROUND((amount - relieved - released) * fx_rate, 4) ELSE 0 END) AS com,
             SUM(CASE WHEN source = 'PO_LINE' THEN ROUND(received_not_invoiced * fx_rate, 4) ELSE 0 END) AS rni
        FROM bg_commitments
       WHERE company_id = ${budget.companyId}::uuid AND fx_rate IS NOT NULL
         AND commit_date BETWEEN ${budget.startDate}::date AND ${budget.endDate}::date AND vote_head_id IS NOT NULL
       GROUP BY vote_head_id),
    ac AS (
      SELECT m.vote_head_id, SUM(jl.base_debit - jl.base_credit) AS actual
        FROM journal_lines jl
        JOIN journals j ON j.id = jl.journal_id
        JOIN LATERAL (
          SELECT vote_head_id FROM bg_vote_head_accounts x
           WHERE x.company_id = j.company_id AND x.account_id = jl.account_id AND (x.facility_id IS NULL OR x.facility_id = jl.facility_id)
           ORDER BY x.facility_id NULLS LAST LIMIT 1) m ON TRUE
       WHERE j.company_id = ${budget.companyId}::uuid AND j.status IN ('POSTED', 'REVERSED')
         AND j.journal_date BETWEEN ${budget.startDate}::date AND ${budget.endDate}::date
         ${NOT_ACCRUAL}
       GROUP BY m.vote_head_id),
    al AS (
      SELECT l.vote_head_id, SUM(l.amount) AS alloc
        FROM bg_allocation_lines l JOIN bg_allocation_runs r ON r.id = l.run_id
       WHERE r.company_id = ${budget.companyId}::uuid AND r.status = 'APPROVED'
         AND r.approved_at::date BETWEEN ${budget.startDate}::date AND ${budget.endDate}::date
       GROUP BY l.vote_head_id)
    SELECT vh.id,
           COALESCE(bl.original, 0)::text AS original, COALESCE(bl.revised, 0)::text AS revised,
           COALESCE(cm.pre, 0)::text AS pre, COALESCE(cm.com, 0)::text AS com, COALESCE(cm.rni, 0)::text AS rni,
           COALESCE(ac.actual, 0)::text AS actual, COALESCE(al.alloc, 0)::text AS alloc
      FROM vh
      LEFT JOIN bl ON bl.vote_head_id = vh.id
      LEFT JOIN cm ON cm.vote_head_id = vh.id
      LEFT JOIN ac ON ac.vote_head_id = vh.id
      LEFT JOIN al ON al.vote_head_id = vh.id`;
  return rows.map(
    (r): VoteHeadFigures => ({
      voteHeadId: r.id,
      original: num(r.original),
      revisions: num(r.revised),
      preCommitted: num(r.pre),
      committed: num(r.com),
      receivedNotInvoiced: num(r.rni),
      actual: num(r.actual),
      allocated: num(r.alloc),
    }),
  );
}

/** The approved budget whose window contains the date, if any. */
export async function approvedBudgetFor(tx: Tx, companyId: string, date: Date) {
  return tx.budget.findFirst({ where: { companyId, status: 'APPROVED', startDate: { lte: date }, endDate: { gte: date } } });
}
