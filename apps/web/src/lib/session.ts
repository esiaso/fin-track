'use client';

// Browser session: the FinTrack session token opened by SynergyOne single sign-on or a password (or, in development, a seeded JWT).
const TOKEN_KEY = 'fintrack.token';
const COMPANY_KEY = 'fintrack.companyId';

function safeGet(key: string) {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function safeSet(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

export const session = {
  token: () => safeGet(TOKEN_KEY),
  setToken: (t: string | null) => safeSet(TOKEN_KEY, t),
  companyId: () => safeGet(COMPANY_KEY),
  setCompanyId: (id: string | null) => safeSet(COMPANY_KEY, id),
  /** A token is present and not past its expiry. */
  isValid() {
    const c = session.claims();
    return !!c && (!c.exp || c.exp * 1000 > Date.now());
  },
  signOut(reason?: 'expired') {
    safeSet(TOKEN_KEY, null);
    if (typeof window !== 'undefined') window.location.href = reason ? `/login?reason=${reason}` : '/login';
  },
  /** The token belongs to a FinTrack session (it carries a session id), not a pasted development token. */
  wasSso(t: string | null) {
    if (!t) return false;
    try {
      return !!JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sid;
    } catch {
      return false;
    }
  },
  claims(): { sub?: string; sid?: string; exp?: number; roles?: { role: string; companyId?: string | null }[] } | null {
    const t = safeGet(TOKEN_KEY);
    if (!t) return null;
    try {
      return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    } catch {
      return null;
    }
  },
};
