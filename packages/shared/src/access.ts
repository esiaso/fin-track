import { Permission, Role, ROLE_PERMISSIONS } from './permissions';

/** Roles people can be granted through access requests (integrations sign their events instead). */
export const GRANTABLE_ROLES = (Object.keys(ROLE_PERMISSIONS) as Role[]).filter((r) => r !== 'INTEGRATION_CLIENT');

export const ROLE_LABEL: Record<Role, string> = {
  SYSTEM_ADMIN: 'System administrator',
  FINANCE_CONTROLLER: 'Finance controller',
  CHIEF_ACCOUNTANT: 'Chief accountant',
  ACCOUNTANT: 'Accountant',
  AP_OFFICER: 'AP officer',
  AR_OFFICER: 'AR officer',
  CLAIMS_MANAGER: 'Claims manager',
  CLAIMS_OFFICER: 'Claims officer',
  DEBT_MANAGER: 'Debt manager',
  DEBT_OFFICER: 'Debt officer',
  PAYROLL_ACCOUNTANT: 'Payroll accountant',
  TREASURY_OFFICER: 'Treasury officer',
  AUDITOR: 'Internal auditor',
  DATA_PROTECTION_OFFICER: 'Data protection officer',
  CLAIMS_AUDIT_LEAD: 'Claims audit lead',
  CREDIT_CLAIMS_LEAD: 'Credit control & claims lead',
  CREDIT_CONTROL_MANAGER: 'Credit control manager',
  SENIOR_CREDIT_OFFICER: 'Senior credit officer',
  DEBT_COLLECTIONS_LEAD: 'Debt collections lead',
  TREASURY_MANAGER: 'Treasury manager',
  TREASURY_ACCOUNTANT: 'Treasury accountant',
  SENIOR_GENERAL_ACCOUNTANT: 'Senior general accountant',
  FINANCIAL_REPORTING_LEAD: 'Financial reporting lead',
  TARIFF_COSTING_MANAGER: 'Tariff & costing manager',
  FINANCIAL_ANALYST: 'Financial analyst',
  TARIFF_COMPLIANCE_OFFICER: 'Tariff compliance officer',
  TARIFF_COMMITTEE_MEMBER: 'Tariff committee member',
  PAYROLL_MANAGER: 'Payroll manager',
  SENIOR_PAYROLL_OFFICER: 'Senior payroll officer',
  HR_FINANCE_LEAD: 'HR & finance lead',
  PROCUREMENT_MANAGER: 'Procurement manager',
  SUPPLY_CHAIN_ANALYST: 'Supply chain analyst',
  STORES_INVENTORY_CONTROLLER: 'Stores & inventory controller',
  KPI_OWNER: 'KPI owner (role held in another app)',
  HOSPITAL_EXECUTIVE: 'Hospital executive (read only)',
  INTEGRATION_CLIENT: 'Integration client',
};

/**
 * Pairs of roles one person should not hold over the same company, because together they let one person
 * start and finish the same transaction (A-ACC-03). A conflicting grant needs a written justification and is
 * shown to the approver; it is not refused outright, because small sites sometimes have no one else.
 */
export const SOD_CONFLICTS: { roles: [Role, Role]; reason: string }[] = [
  { roles: ['ACCOUNTANT', 'CHIEF_ACCOUNTANT'], reason: 'drafts and approves the same journals' },
  { roles: ['AP_OFFICER', 'TREASURY_OFFICER'], reason: 'records supplier invoices and releases their payment' },
  { roles: ['AP_OFFICER', 'CHIEF_ACCOUNTANT'], reason: 'records supplier invoices and approves their payment' },
  { roles: ['PAYROLL_ACCOUNTANT', 'TREASURY_OFFICER'], reason: 'prepares pay runs and releases them to the bank' },
  { roles: ['AR_OFFICER', 'DEBT_MANAGER'], reason: 'applies receipts and writes off the same debts' },
  { roles: ['ACCOUNTANT', 'TREASURY_OFFICER'], reason: 'drafts bank entries and also handles the cash they describe' },
  // Increment 21 roles
  { roles: ['AR_OFFICER', 'CREDIT_CONTROL_MANAGER'], reason: 'applies receipts and writes off the same debts' },
  { roles: ['TREASURY_ACCOUNTANT', 'TREASURY_MANAGER'], reason: 'prepares bank reconciliations and entries and approves them' },
  { roles: ['TREASURY_ACCOUNTANT', 'TREASURY_OFFICER'], reason: 'drafts bank entries and also releases payments' },
  { roles: ['SENIOR_GENERAL_ACCOUNTANT', 'CHIEF_ACCOUNTANT'], reason: 'drafts and approves the same journals' },
  { roles: ['PAYROLL_MANAGER', 'TREASURY_OFFICER'], reason: 'prepares pay runs and releases them to the bank' },
  // Increment 25
  { roles: ['TARIFF_COSTING_MANAGER', 'TARIFF_COMMITTEE_MEMBER'], reason: 'proposes price changes and approves them' },
  { roles: ['FINANCIAL_ANALYST', 'TARIFF_COMMITTEE_MEMBER'], reason: 'proposes price changes and approves them' },
  { roles: ['SENIOR_PAYROLL_OFFICER', 'TREASURY_OFFICER'], reason: 'prepares pay runs and releases them to the bank' },
  { roles: ['PROCUREMENT_MANAGER', 'AP_OFFICER'], reason: 'orders from suppliers and records their invoices' },
];

/** Roles that only read; holding one with a role that changes the books is a conflict for an auditor. */
const READ_ONLY_ROLES: Role[] = ['AUDITOR'];
const ADMIN_ROLES: Role[] = ['SYSTEM_ADMIN'];
const changesBooks = (r: Role) => (ROLE_PERMISSIONS[r] ?? []).some((p) => !p.endsWith(':read'));

export interface Grant { role: string; companyId?: string | null; facilityId?: string | null }
export interface Conflict { roles: [string, string]; companyId: string | null; reason: string }

const overlap = (a: Grant, b: Grant) => !a.companyId || !b.companyId || a.companyId === b.companyId;

/** Conflicts that adding `next` to `held` would create (only those involving `next`). */
export function sodConflicts(held: Grant[], next: Grant): Conflict[] {
  const out: Conflict[] = [];
  for (const h of held) {
    if (!overlap(h, next) || h.role === next.role) continue;
    const pair = [h.role, next.role] as [Role, Role];
    const companyId = next.companyId ?? h.companyId ?? null;
    const rule = SOD_CONFLICTS.find((c) => (c.roles[0] === pair[0] && c.roles[1] === pair[1]) || (c.roles[0] === pair[1] && c.roles[1] === pair[0]));
    if (rule) out.push({ roles: pair, companyId, reason: rule.reason });
    else if ((READ_ONLY_ROLES.includes(pair[0]) && changesBooks(pair[1]) && !READ_ONLY_ROLES.includes(pair[1])) || (READ_ONLY_ROLES.includes(pair[1]) && changesBooks(pair[0]) && !READ_ONLY_ROLES.includes(pair[0])))
      out.push({ roles: pair, companyId, reason: 'an internal auditor would audit their own work' });
    else if ((ADMIN_ROLES.includes(pair[0]) && !ADMIN_ROLES.includes(pair[1])) || (ADMIN_ROLES.includes(pair[1]) && !ADMIN_ROLES.includes(pair[0])))
      out.push({ roles: pair, companyId, reason: 'the person who sets up access also works in the books' });
  }
  return out;
}

/** Permissions that, held over every company, keep access administrable (A-ACC-05). */
export const ACCESS_KEEPERS: Permission[] = ['user:manage', 'user:approve'] as Permission[];
