import { readFileSync } from 'fs';
import path from 'path';
import { test as base, expect, type Page } from '@playwright/test';

interface Tokens { companyId: string; users: Record<string, { id: string; name: string; email: string; token: string }> }
const file = process.env.E2E_TOKENS_FILE ?? path.join(__dirname, '.auth', 'tokens.json');
let cached: Tokens | null = null;
export const tokens = (): Tokens => (cached ??= JSON.parse(readFileSync(file, 'utf8')) as Tokens);

/** Seeded users by role (the part of their email before "@"). */
export const USERS = {
  controller: 'controller',
  maker: 'accountant',
  checker: 'chief',
  auditor: 'auditor',
  apOfficer: 'ap.officer',
  treasury: 'treasury',
  arOfficer: 'ar.officer',
  debtManager: 'debt.manager',
  claimsOfficer: 'claims',
  claimsManager: 'claims.manager',
  dpo: 'dpo',
  admin: 'admin',
} as const;
export type Who = keyof typeof USERS;

const appOrigin = new URL(process.env.E2E_BASE_URL ?? 'http://localhost:3000').origin;
const apiOrigin = new URL(process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1').origin;

export interface Watch {
  consoleErrors: string[];
  external: string[];
  apiFailures: { status: number; url: string }[];
}

/** Signs the page in as a seeded user, the way the dev sign-in does: token and company in local storage. */
export async function signIn(page: Page, who: Who) {
  const t = tokens();
  const u = t.users[USERS[who]];
  if (!u) throw new Error(`No seeded user "${USERS[who]}" in the tokens file`);
  await page.addInitScript(([token, companyId]) => {
    window.localStorage.setItem('fintrack.token', token);
    window.localStorage.setItem('fintrack.companyId', companyId);
  }, [u.token, t.companyId] as const);
  return u;
}

/** Records console errors, any request that leaves the app and API origins, and failed API calls. */
export function watch(page: Page): Watch {
  const w: Watch = { consoleErrors: [], external: [], apiFailures: [] };
  page.on('console', (m) => { if (m.type() === 'error') w.consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => w.consoleErrors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['http:', 'https:'].includes(u.protocol)) return; // data:, blob:
    if (u.origin !== appOrigin && u.origin !== apiOrigin) w.external.push(r.url());
  });
  page.on('response', (r) => {
    if (r.url().startsWith(apiOrigin) && r.status() >= 400) w.apiFailures.push({ status: r.status(), url: r.url() });
  });
  return w;
}

export const test = base;
export { expect };
