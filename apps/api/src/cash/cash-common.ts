import { Prisma } from '@prisma/client';
import { d, Decimal, MatchRuleConfig, MatchSide, Permission } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { AuthUser } from '../auth/auth.types';
import { assertScope } from '../auth/scope';
import { DomainError, NotFound } from '../common/errors';

export { dec, s4, iso, addDays, assertApprovalLimit, resolveAccounts } from '../ap/ap-common';
export { nextDocNo } from '../payroll/payroll-common';

export const SOD = (what: string) => new DomainError('SOD_VIOLATION', `The person who prepared the ${what} cannot approve it`, 403);

/** Serialise every change that touches one bank account's matching or reconciliation state. */
export async function lockBankAccount(tx: Tx, bankAccountId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'cash:' + bankAccountId}))`;
}

export async function bankAccountFor(tx: Tx, user: AuthUser, id: string, perm: Permission) {
  const b = await tx.bankAccount.findUnique({ where: { id } });
  if (!b) throw NotFound('Bank account', id);
  assertScope(user, perm, b.companyId, b.facilityId);
  return b;
}

/** Latest approved reconciliation date: nothing that clears on or before it may change any more. */
export async function lastApprovedAsOf(tx: Tx, bankAccountId: string): Promise<Date | null> {
  const r = await tx.cbReconciliation.findFirst({ where: { bankAccountId, status: 'APPROVED' }, orderBy: { asOfDate: 'desc' }, select: { asOfDate: true } });
  return r?.asOfDate ?? null;
}

export async function firstStatementFrom(tx: Tx, bankAccountId: string): Promise<Date | null> {
  const s = await tx.bankStatement.findFirst({ where: { bankAccountId }, orderBy: { periodFrom: 'asc' }, select: { periodFrom: true } });
  return s?.periodFrom ?? null;
}

export interface GlItem {
  id: string;
  journalId: string;
  journalNo: string | null;
  date: string;
  amount: Decimal;
  description: string;
  sourceEntityType: string | null;
  text: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GL lines on the bank account's GL account (posted and reversed journals, in the account's currency). The amount is
 * debit - credit. `onlyOpen` keeps lines that are in no live match; `lineIds` restricts to given lines.
 */
export async function glItems(tx: Tx, bank: { accountId: string; currency: string }, opts: { onlyOpen?: boolean; to?: string; lineIds?: string[]; limit?: number } = {}): Promise<GlItem[]> {
  const rows = await tx.$queryRaw<{ id: string; journal_id: string; journal_no: string | null; journal_date: Date; amount: string; jdesc: string; ldesc: string | null; dims: unknown; set: string | null }[]>`
    SELECT jl.id, j.id AS journal_id, j.journal_no, j.journal_date, (jl.debit - jl.credit)::text AS amount, j.description AS jdesc, jl.description AS ldesc,
           jl.dimensions AS dims, j.source_entity_type AS set
      FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
     WHERE jl.account_id = ${bank.accountId}::uuid AND j.status IN ('POSTED', 'REVERSED') AND jl.currency = ${bank.currency}
       ${opts.to ? Prisma.sql`AND j.journal_date <= ${opts.to}::date` : Prisma.empty}
       ${opts.lineIds ? Prisma.sql`AND jl.id = ANY(${opts.lineIds}::uuid[])` : Prisma.empty}
       ${opts.onlyOpen ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM cb_match_items mi WHERE mi.journal_line_id = jl.id AND mi.active)` : Prisma.empty}
     ORDER BY j.journal_date, j.journal_no NULLS LAST, jl.line_no
     ${opts.limit ? Prisma.sql`LIMIT ${opts.limit}` : Prisma.empty}`;
  return rows.map((r) => {
    const dims = r.dims && typeof r.dims === 'object' ? Object.values(r.dims as Record<string, unknown>).filter((v): v is string | number => (typeof v === 'string' && !UUID.test(v)) || typeof v === 'number') : [];
    const description = r.ldesc || r.jdesc;
    return {
      id: r.id,
      journalId: r.journal_id,
      journalNo: r.journal_no,
      date: r.journal_date.toISOString().slice(0, 10),
      amount: d(r.amount),
      description,
      sourceEntityType: r.set,
      text: [r.journal_no, r.jdesc, r.ldesc, ...dims].filter(Boolean).join(' '),
    };
  });
}

export const statementText = (l: { reference: string | null; description: string; counterparty: string | null; bankTxnId: string | null }) =>
  [l.reference, l.description, l.counterparty, l.bankTxnId].filter(Boolean).join(' ');

export const asSide = (x: { id: string; date: string; amount: Decimal; text: string }): MatchSide => ({ id: x.id, date: x.date, amount: x.amount, text: x.text });

/** Used when a company has configured no matching rules of its own. */
export const DEFAULT_RULES: (MatchRuleConfig & { name: string; priority: number })[] = [
  { name: 'Reference and amount', kind: 'REFERENCE', dateWindowDays: 7, autoConfirm: true, priority: 10 },
  { name: 'Bulk payment run / grouped payouts', kind: 'GROUP', dateWindowDays: 7, autoConfirm: true, priority: 20 },
  { name: 'Amount and date (needs confirming)', kind: 'AMOUNT_DATE', dateWindowDays: 3, autoConfirm: false, priority: 30 },
];

export const sumOf = (xs: { amount: Decimal | Prisma.Decimal | string }[]) => xs.reduce((a, x) => a.plus(d(x.amount.toString())), d(0));

/** Book (GL) balance of the company's active bank, M-PESA, cash and card accounts in the base currency at the end of a day. */
export async function bookCashOn(tx: Tx | { $queryRaw: Tx['$queryRaw'] }, companyId: string, currency: string, date: string): Promise<Decimal> {
  const [r] = await tx.$queryRaw<{ total: Prisma.Decimal }[]>`
    SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS total
      FROM cb_bank_accounts b
      JOIN journal_lines jl ON jl.account_id = b.account_id AND jl.currency = b.currency
      JOIN journals j ON j.id = jl.journal_id
     WHERE b.company_id = ${companyId}::uuid AND b.active AND b.currency = ${currency}
       AND j.status IN ('POSTED', 'REVERSED') AND j.journal_date <= ${date}::date`;
  return d(r.total.toString());
}
