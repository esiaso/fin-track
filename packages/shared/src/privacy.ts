/**
 * Data protection (Kenya Data Protection Act, 2019): what personal data FinTrack holds, how long each class is kept,
 * and the deadlines for data subject requests. Every default here is a proposal that needs sign-off by the
 * data protection officer and legal counsel (docs/assumptions.md, A-DP-*).
 */

/** Payload keys that carry personal data in integration events. */
export const PII_SEALED_KEYS = ['payee_account'] as const;
/** Keys removed from stored integration payloads once the retention period for raw events has passed. */
export const PII_REDACTED_KEYS = ['payee_account', 'payee_bank_code', 'patient_ref', 'debtor_ref', 'encounter_ref', 'employee_ref'] as const;
export const SEALED_PREFIX = 'pii:';
export const REDACTED = '[redacted]';

export type RetentionAction = 'REDACT' | 'PURGE' | 'REVIEW';
export interface RetentionClass {
  code: RetentionClassCode;
  title: string;
  description: string;
  action: RetentionAction;
  /** Starting point of the clock. */
  clock: string;
  defaultDays: number;
  /** Policy cannot go below this (statutory or audit minimum). */
  minDays: number;
}
export type RetentionClassCode = 'INBOX_PERSONAL_FIELDS' | 'REPORT_FILES' | 'ACCESS_LOG' | 'FINANCIAL_RECORDS';

export const RETENTION_CLASSES: RetentionClass[] = [
  {
    code: 'INBOX_PERSONAL_FIELDS', title: 'Personal fields in raw integration events', action: 'REDACT',
    description: 'Patient, debtor, encounter and employee references and payee details inside stored CliniTrack and PeopleTrack events. The posted records keep what finance needs; the raw copy only matters while an event can still be retried.',
    clock: 'From the day the event was processed', defaultDays: 90, minDays: 30,
  },
  {
    code: 'REPORT_FILES', title: 'Stored report pack files', action: 'PURGE',
    description: 'PDF and Excel files of management packs. The run record and its SHA-256 fingerprint are kept so a copy held elsewhere can still be verified.',
    clock: 'From the day the pack was built', defaultDays: 365, minDays: 30,
  },
  {
    code: 'ACCESS_LOG', title: 'Personal data access log', action: 'PURGE',
    description: 'Who viewed, exported or decrypted patient, employee or doctor data.',
    clock: 'From the access', defaultDays: 730, minDays: 365,
  },
  {
    code: 'FINANCIAL_RECORDS', title: 'Financial records', action: 'REVIEW',
    description: 'Posted journals and the sub-ledger records behind them. Never deleted automatically: records past the period are counted for a documented decision.',
    clock: 'From the end of the posting date', defaultDays: 2557, minDays: 2557,
  },
];
export const retentionClass = (code: string) => RETENTION_CLASSES.find((c) => c.code === code);

export type SubjectType = 'PATIENT' | 'EMPLOYEE' | 'DOCTOR';
export const SUBJECT_TYPES: SubjectType[] = ['PATIENT', 'EMPLOYEE', 'DOCTOR'];
export type DataRequestKind = 'ACCESS' | 'RECTIFICATION' | 'ERASURE' | 'OBJECTION';
export const DATA_REQUEST_KINDS: DataRequestKind[] = ['ACCESS', 'RECTIFICATION', 'ERASURE', 'OBJECTION'];
/** Days to respond, counted from receipt. Proposed defaults; confirm against the Data Protection (General) Regulations. */
export const DATA_REQUEST_DUE_DAYS: Record<DataRequestKind, number> = { ACCESS: 7, RECTIFICATION: 14, ERASURE: 14, OBJECTION: 14 };

export type AccessAction = 'VIEW' | 'EXPORT' | 'DECRYPT';

/** Record of processing: what FinTrack holds about people, where, why and how it is protected. */
export const DATA_INVENTORY: { subject: SubjectType | 'STAFF_USER'; data: string; where: string; source: string; purpose: string; protection: string }[] = [
  { subject: 'PATIENT', data: 'Pseudonymous patient reference, invoice and payment amounts, collection notes', where: 'AR invoices, items, remittances, promises, collection activities', source: 'CliniTrack', purpose: 'Billing, collection and reconciliation of patient balances', protection: 'No names, ID or phone numbers are received; reads of a patient statement are logged' },
  { subject: 'PATIENT', data: 'Payer membership reference (redacted upstream)', where: 'AR invoices', source: 'CliniTrack', purpose: 'Claims to SHA and insurers', protection: 'Redacted by CliniTrack; removed from raw events after the retention period' },
  { subject: 'EMPLOYEE', data: 'Pseudonymous employee reference, net pay and pay components', where: 'Payroll batch lines', source: 'PeopleTrack', purpose: 'Payroll expense, liabilities and net pay', protection: 'No names, ID or KRA PIN; batch detail reads are logged' },
  { subject: 'EMPLOYEE', data: 'Bank account or M-PESA number', where: 'Payroll payees', source: 'PeopleTrack', purpose: 'Paying net salary', protection: 'AES-256-GCM at rest, also inside raw events; shown masked; decrypted only for the treasury user releasing a pay run, logged' },
  { subject: 'DOCTOR', data: 'Name, fee contract, entitlements and statements', where: 'Doctors, contracts, fund ledger', source: 'FinTrack users and CliniTrack', purpose: "Doctors' fee settlement", protection: 'Statement reads are logged' },
  { subject: 'DOCTOR', data: 'Bank account or M-PESA number', where: 'Doctors', source: 'FinTrack users', purpose: 'Paying doctor fees', protection: 'AES-256-GCM at rest; revealed only to pay-execute holders, logged' },
  { subject: 'STAFF_USER', data: 'Name, work email, username, password (hash only), roles, actions', where: 'Users, audit log, access log', source: 'SynergyOne sign-in', purpose: 'Access control and accountability', protection: 'Hash-chained audit log; access log append-only' },
];

/** Applies `fn` to every string stored under one of `keys`, at any depth. Returns a copy; the input is not changed. */
export function mapPii(value: unknown, keys: readonly string[], fn: (v: string, key: string) => unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => mapPii(v, keys, fn));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = keys.includes(k) && typeof v === 'string' ? fn(v, k) : mapPii(v, keys, fn);
    return out;
  }
  return value;
}

/** Adds `days` to an ISO date (YYYY-MM-DD). */
export function addIsoDays(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
