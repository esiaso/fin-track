import { PayrollLiability, PayrollLine } from '@prisma/client';
import { d, Decimal } from '@fintrack/shared';
import { Tx } from '../prisma/prisma.service';
import { dec } from '../ap/ap-common';

export { dec, s4, iso, resolveAccounts, assertApprovalLimit } from '../ap/ap-common';
export { sumDec, daysBetween } from '../ar/ar-common';

export const PAYROLL_NET = 'PAYROLL_NET';
/** Where the cents go when an M-PESA salary is rounded down to whole shillings (Increment 27, A-BANK-06). */
export const PAYROLL_ROUNDING = 'PAYROLL_ROUNDING';

/**
 * What actually leaves the account for a pay run item. M-PESA moves whole shillings, so an M-PESA salary is paid
 * rounded down and the cents settle the net pay through the rounding account; other methods pay the amount as it is.
 */
export function payout(method: string, amount: Decimal): { pay: Decimal; rounding: Decimal } {
  if (method !== 'MPESA') return { pay: amount, rounding: d(0) };
  const pay = amount.toDecimalPlaces(0, Decimal.ROUND_DOWN);
  return pay.gt(0) ? { pay, rounding: amount.minus(pay) } : { pay: amount, rounding: d(0) };
}
export const STAFF_ADVANCES = 'STAFF_ADVANCES';
export const expenseKey = (k: string) => `PAYROLL_EXPENSE:${k}`;
export const bankKeyFor = (method: string) => (method === 'MPESA' ? 'BANK:MPESA' : 'BANK:DEFAULT');

/** Live batch statuses: posted to the ledger and not reversed. */
export const POSTED_STATES = ['POSTED', 'PARTIALLY_SETTLED', 'SETTLED'] as const;

export const lineOpen = (l: Pick<PayrollLine, 'netPay' | 'paidAmount'>): Decimal => {
  const n = dec(l.netPay);
  return n.gt(0) ? n.minus(dec(l.paidAmount)) : d(0);
};

export const liabilityOpen = (l: Pick<PayrollLiability, 'amount' | 'settled'>): Decimal => dec(l.amount).minus(dec(l.settled));

/** Statutory due date: the given day of the month after the payroll period (period = YYYY-MM). */
export function dueDateFor(periodCode: string, day: number): Date {
  const [y, m] = periodCode.split('-').map(Number);
  return new Date(Date.UTC(y, m, day)); // month index m = following month
}

/** Lock rows of one table in id order (deadlock-free between concurrent payments). */
export async function lockRows(tx: Tx, table: 'pr_lines' | 'pr_liabilities' | 'pr_pay_runs' | 'pr_remittances' | 'pr_batches', ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  if (!sorted.length) return;
  // Table name comes from the closed union above, never from input.
  await tx.$queryRawUnsafe(`SELECT id FROM ${table} WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, sorted);
}

export async function nextDocNo(tx: Tx, companyId: string, docType: string, prefix: string) {
  await tx.documentSequence.upsert({ where: { companyId_docType: { companyId, docType } }, update: {}, create: { companyId, docType, prefix } });
  const rows = await tx.$queryRaw<{ v: number; prefix: string }[]>`
    UPDATE document_sequences SET next_value = next_value + 1 WHERE company_id = ${companyId}::uuid AND doc_type = ${docType} RETURNING next_value - 1 AS v, prefix`;
  return `${rows[0].prefix}-${String(rows[0].v).padStart(6, '0')}`;
}

/** Recompute a posted batch's settlement status from its lines and liabilities. */
export async function refreshBatchStatus(tx: Tx, batchId: string) {
  const b = await tx.payrollBatch.findUniqueOrThrow({ where: { id: batchId }, include: { lines: true, liabilities: { where: { reversedAt: null } } } });
  if (!(POSTED_STATES as readonly string[]).includes(b.status)) return b.status;
  const linesDone = b.lines.every((l) => lineOpen(l).isZero());
  const liabDone = b.liabilities.every((l) => liabilityOpen(l).isZero());
  const anyActivity = b.lines.some((l) => dec(l.paidAmount).gt(0)) || b.liabilities.some((l) => !dec(l.settled).isZero());
  const status = linesDone && liabDone ? 'SETTLED' : anyActivity ? 'PARTIALLY_SETTLED' : 'POSTED';
  if (status !== b.status) await tx.payrollBatch.update({ where: { id: batchId }, data: { status } });
  return status;
}

export function lineStatus(netPay: Decimal, paid: Decimal): 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'NOT_PAYABLE' {
  if (netPay.lte(0)) return 'NOT_PAYABLE';
  if (paid.isZero()) return 'UNPAID';
  return paid.gte(netPay) ? 'PAID' : 'PARTIALLY_PAID';
}
