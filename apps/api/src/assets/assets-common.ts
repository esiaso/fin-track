import { Tx } from '../prisma/prisma.service';
import { PrismaService } from '../prisma/prisma.service';

export const ASSET_SOURCE = 'fixed_asset';
export const ASSET_OPENING = 'ASSET_OPENING';
export const ASSET_DISPOSAL_GAIN_LOSS = 'ASSET_DISPOSAL_GAIN_LOSS';
/** Assets on the register (capitalised and not rejected). */
export const ON_REGISTER = ['ACTIVE', 'FULLY_DEPRECIATED', 'DISPOSED'] as const;
export const IN_USE = ['ACTIVE', 'FULLY_DEPRECIATED'] as const;

/** Serialise asset work per company: capitalisation, depreciation, disposal and transfer all move the same balances. */
export async function lockAssets(tx: Tx, companyId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'assets:' + companyId}))`;
}

export const prevDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Base-currency debit-minus-credit balance of each account at a date (posted journals by journal date), optionally for one facility. */
export async function glBalances(db: Tx | PrismaService, companyId: string, accountIds: string[], asOf: string, facilityId?: string | null): Promise<Map<string, string>> {
  if (!accountIds.length) return new Map();
  const rows = facilityId
    ? await db.$queryRaw<{ account_id: string; bal: string }[]>`
        SELECT jl.account_id, COALESCE(SUM(jl.base_debit - jl.base_credit), 0)::text AS bal
          FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${asOf}::date
           AND jl.account_id = ANY(${accountIds}::uuid[]) AND jl.facility_id = ${facilityId}::uuid
         GROUP BY jl.account_id`
    : await db.$queryRaw<{ account_id: string; bal: string }[]>`
        SELECT jl.account_id, COALESCE(SUM(jl.base_debit - jl.base_credit), 0)::text AS bal
          FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
         WHERE j.company_id = ${companyId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${asOf}::date
           AND jl.account_id = ANY(${accountIds}::uuid[])
         GROUP BY jl.account_id`;
  return new Map(rows.map((r) => [r.account_id, r.bal]));
}
