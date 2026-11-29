import { Tx } from '../prisma/prisma.service';

export { dec, s4, iso, resolveAccounts, assertApprovalLimit } from '../ap/ap-common';
export { sumDec } from '../ar/ar-common';
export { nextDocNo } from '../payroll/payroll-common';

/** Posting keys (see fixtures / account mappings). */
export const DOCTOR_FUND = 'DOCTOR_FUND';
export const DOCTOR_ADVANCES = 'DOCTOR_ADVANCES';
export const DOCTOR_FEE_EXPENSE = 'DOCTOR_FEE_EXPENSE';
export const WHT_PAYABLE = 'WHT_PAYABLE';
export const bankKeyFor = (method: string) => (method === 'MPESA' ? 'BANK:MPESA' : 'BANK:DEFAULT');

/**
 * Serialise every write to one company's doctor sub-ledger (entitlement sync, advance payments, settlement approval
 * and disbursement). Concurrent requests queue here, so balances, capacities and allocations are always computed on
 * committed figures and can never be over-allocated.
 */
export async function lockDoctorLedger(tx: Tx, companyId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'doctor-fees:' + companyId}))`;
}

/** Period code YYYY-MM -> [first day, first day of next month). */
export function periodRange(periodCode: string): { from: Date; to: Date } {
  const [y, m] = periodCode.split('-').map(Number);
  return { from: new Date(Date.UTC(y, m - 1, 1)), to: new Date(Date.UTC(y, m, 1)) };
}
