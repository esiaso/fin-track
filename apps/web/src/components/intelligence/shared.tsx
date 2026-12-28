import { FindingEvidence } from '@/lib/api';
import { formatAmount } from '@/lib/utils';

export const RISK_LABEL: Record<string, string> = { LOW: 'Low', MEDIUM: 'Medium', HIGH: 'High', CRITICAL: 'Critical' };
export const STATUS_LABEL: Record<string, string> = { OPEN: 'Not assigned', ASSIGNED: 'Assigned', INVESTIGATING: 'Investigating', AWAITING_REVIEW: 'Awaiting review', CLOSED: 'Closed' };
/** OPEN is green elsewhere (an open period); a finding nobody holds needs attention, so it gets its own tone. */
export const statusTone = (s: string) => (s === 'OPEN' ? 'PENDING' : s);

export const monthName = (period: string) => new Date(`${period}-01T00:00:00Z`).toLocaleDateString('en-KE', { month: 'short', year: 'numeric', timeZone: 'UTC' });
export const confidence = (c: number) => `${Math.round(c * 100)}%`;

export function evidenceValue(e: FindingEvidence, currency: string) {
  if (e.kind === 'MONEY') return formatAmount(e.value, currency);
  if (e.kind === 'PERCENT') return `${e.value}%`;
  if (e.kind === 'DAYS') return `${e.value} days`;
  if (e.kind === 'TIMES') return `${e.value} times`;
  return e.value;
}

const RECORDS: Record<string, { label: string; path: (id: string) => string }> = {
  journal: { label: 'Journal', path: (id) => `/journals/${id}` },
  ap_invoice: { label: 'Supplier invoice', path: (id) => `/ap/invoices/${id}` },
  ap_payment_run: { label: 'Payment run', path: (id) => `/ap/payment-runs/${id}` },
  ar_invoice: { label: 'Debtor invoice', path: (id) => `/ar/invoices/${id}` },
  ar_remittance: { label: 'Remittance', path: (id) => `/ar/remittances/${id}` },
  ar_write_off: { label: 'Write-off', path: () => '/ar/write-offs' },
  cb_statement_line: { label: 'Bank statement line', path: () => '/cash/statements' },
};
export const recordOf = (entityType: string) => RECORDS[entityType] ?? { label: entityType.replace(/_/g, ' '), path: () => null };
export const SOURCE_PAGE: [RegExp, string][] = [[/^\/budgets/, 'Open the vote head'], [/^\/cash\/forecast/, 'Open the cash forecast'], [/^\/ar\/collections/, 'Open collections']];
