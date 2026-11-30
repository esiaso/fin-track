import { Permission } from '@fintrack/shared';

export interface RoleGrant {
  role: string;
  companyId?: string | null;
  facilityId?: string | null;
}

export interface AuthUser {
  id: string;
  email?: string;
  /** Set when the token is a FinTrack single sign-on session. */
  sessionId?: string;
  roles: RoleGrant[];
  permissions: Set<Permission>;
}
