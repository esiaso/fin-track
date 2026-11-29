/**
 * Role -> permission matrix. Default proposal; requires finance-team sign-off (see docs/assumptions.md, A-SEC-*).
 * Separation of duties is enforced in services (maker != checker), not only by role assignment.
 */
export const Permission = {
  LEDGER_READ: 'ledger:read',
  JOURNAL_CREATE: 'journal:create',
  JOURNAL_APPROVE: 'journal:approve',
  JOURNAL_POST: 'journal:post',
  JOURNAL_REVERSE: 'journal:reverse',
  PERIOD_MANAGE: 'period:manage',
  ACCOUNT_MANAGE: 'account:manage',
  INTEGRATION_INGEST: 'integration:ingest',
  INTEGRATION_ADMIN: 'integration:admin',
  AUDIT_READ: 'audit:read',
  REPORT_READ: 'report:read',
  AP_READ: 'ap:read',
  AP_MANAGE: 'ap:manage',
  AP_APPROVE: 'ap:approve',
  AP_PAY_EXECUTE: 'ap:pay-execute',
  AR_READ: 'ar:read',
  AR_MANAGE: 'ar:manage',
  AR_APPROVE: 'ar:approve',
  CLAIMS_MANAGE: 'claims:manage',
  PAYROLL_READ: 'payroll:read',
  PAYROLL_MANAGE: 'payroll:manage',
  PAYROLL_APPROVE: 'payroll:approve',
  PAYROLL_PAY_EXECUTE: 'payroll:pay-execute',
} as const;
export type Permission = (typeof Permission)[keyof typeof Permission];

export const Role = {
  SYSTEM_ADMIN: 'SYSTEM_ADMIN',
  FINANCE_CONTROLLER: 'FINANCE_CONTROLLER',
  CHIEF_ACCOUNTANT: 'CHIEF_ACCOUNTANT',
  ACCOUNTANT: 'ACCOUNTANT',
  AP_OFFICER: 'AP_OFFICER',
  AR_OFFICER: 'AR_OFFICER',
  CLAIMS_MANAGER: 'CLAIMS_MANAGER',
  CLAIMS_OFFICER: 'CLAIMS_OFFICER',
  DEBT_MANAGER: 'DEBT_MANAGER',
  DEBT_OFFICER: 'DEBT_OFFICER',
  PAYROLL_ACCOUNTANT: 'PAYROLL_ACCOUNTANT',
  TREASURY_OFFICER: 'TREASURY_OFFICER',
  AUDITOR: 'AUDITOR',
  INTEGRATION_CLIENT: 'INTEGRATION_CLIENT',
} as const;
export type Role = (typeof Role)[keyof typeof Role];

const P = Permission;
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  SYSTEM_ADMIN: [P.INTEGRATION_ADMIN, P.ACCOUNT_MANAGE, P.AUDIT_READ],
  FINANCE_CONTROLLER: [P.PAYROLL_READ, P.PAYROLL_APPROVE, P.PAYROLL_PAY_EXECUTE, P.AR_READ, P.AR_APPROVE, P.AP_READ, P.AP_APPROVE, P.AP_PAY_EXECUTE, P.LEDGER_READ, P.JOURNAL_APPROVE, P.JOURNAL_POST, P.JOURNAL_REVERSE, P.PERIOD_MANAGE, P.ACCOUNT_MANAGE, P.REPORT_READ, P.AUDIT_READ, P.INTEGRATION_ADMIN],
  CHIEF_ACCOUNTANT: [P.PAYROLL_READ, P.PAYROLL_APPROVE, P.AR_READ, P.AR_APPROVE, P.AP_READ, P.AP_APPROVE, P.LEDGER_READ, P.JOURNAL_CREATE, P.JOURNAL_APPROVE, P.JOURNAL_POST, P.JOURNAL_REVERSE, P.REPORT_READ],
  ACCOUNTANT: [P.LEDGER_READ, P.JOURNAL_CREATE, P.REPORT_READ],
  AP_OFFICER: [P.LEDGER_READ, P.REPORT_READ, P.AP_READ, P.AP_MANAGE],
  AR_OFFICER: [P.LEDGER_READ, P.REPORT_READ, P.AR_READ, P.AR_MANAGE],
  CLAIMS_MANAGER: [P.REPORT_READ, P.AR_READ, P.CLAIMS_MANAGE, P.AR_MANAGE],
  CLAIMS_OFFICER: [P.REPORT_READ, P.AR_READ, P.CLAIMS_MANAGE],
  DEBT_MANAGER: [P.REPORT_READ, P.AR_READ, P.AR_MANAGE],
  DEBT_OFFICER: [P.REPORT_READ, P.AR_READ, P.AR_MANAGE],
  PAYROLL_ACCOUNTANT: [P.LEDGER_READ, P.JOURNAL_CREATE, P.REPORT_READ, P.PAYROLL_READ, P.PAYROLL_MANAGE],
  TREASURY_OFFICER: [P.LEDGER_READ, P.REPORT_READ, P.AR_READ, P.AP_READ, P.AP_PAY_EXECUTE, P.PAYROLL_READ, P.PAYROLL_PAY_EXECUTE],
  AUDITOR: [P.LEDGER_READ, P.REPORT_READ, P.AUDIT_READ, P.AP_READ, P.AR_READ, P.PAYROLL_READ],
  INTEGRATION_CLIENT: [P.INTEGRATION_INGEST],
};

export function permissionsFor(roles: string[]): Set<Permission> {
  const out = new Set<Permission>();
  for (const r of roles) for (const p of ROLE_PERMISSIONS[r as Role] ?? []) out.add(p);
  return out;
}
