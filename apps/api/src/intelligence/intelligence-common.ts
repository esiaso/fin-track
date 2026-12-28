import { DOMAIN_PERMISSION, FINDING_DOMAINS, FindingDomain, Permission, Role, ROLE_PERMISSIONS } from '@fintrack/shared';
import { AuthUser } from '../auth/auth.types';

export { dec, s4, iso, nextDocNo } from '../budgets/budgets-common';

const DAY = 86_400_000;
export const addDays = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const monthStart = (s: string) => `${s.slice(0, 7)}-01`;
export const addMonths = (s: string, n: number) => new Date(Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 10);
export const monthEnd = (s: string) => addDays(addMonths(s, 1), -1);
/** Today in Nairobi: hospital days start there, not in UTC. */
export const today = () => new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10);

type Grants = Pick<AuthUser, 'roles'>;
/** Facilities a permission reaches in a company: null for all of them, an empty list for none. */
export function reach(user: Grants, perm: Permission, companyId: string): string[] | null {
  const grants = user.roles.filter((g) => (ROLE_PERMISSIONS[g.role as Role] ?? []).includes(perm) && (!g.companyId || g.companyId === companyId));
  return grants.some((g) => !g.facilityId) ? null : [...new Set(grants.map((g) => g.facilityId!))];
}

/**
 * Which findings a person may see: the areas whose records they can already read, in the facilities where they hold both
 * that permission and intelligence:read. A finding without a facility needs company-wide access.
 */
export function visibleDomains(user: Grants, companyId: string, base: Permission = Permission.INTELLIGENCE_READ): Map<FindingDomain, string[] | null> {
  const out = new Map<FindingDomain, string[] | null>();
  const own = reach(user, base, companyId);
  for (const domain of FINDING_DOMAINS) {
    const records = reach(user, DOMAIN_PERMISSION[domain], companyId);
    const both = own === null ? records : records === null ? own : own.filter((f) => records.includes(f));
    if (both === null || both.length) out.set(domain, both);
  }
  return out;
}

export function canSee(user: Grants, companyId: string, f: { domain: string; facilityId: string | null }, base?: Permission): boolean {
  const facilities = visibleDomains(user, companyId, base).get(f.domain as FindingDomain);
  return facilities === null || (facilities !== undefined && f.facilityId !== null && facilities.includes(f.facilityId));
}
