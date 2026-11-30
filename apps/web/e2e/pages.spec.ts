import { readFileSync } from 'fs';
import path from 'path';
import { expect, signIn, test, watch, type Who } from './fixtures';

// Every page in the sidebar, read from its definition (so a new page is tested without touching this file).
const navSource = readFileSync(path.join(__dirname, '..', 'src', 'components', 'layout', 'nav.ts'), 'utf8');
const PAGES = [...navSource.matchAll(/\{ title: (['"])(.+?)\1, href: '([^']+)'[^}]*\}/g)]
  .filter((m) => !/soon: true/.test(m[0]))
  .map((m) => ({ title: m[2], href: m[3] }));
if (PAGES.length < 40) throw new Error(`Only ${PAGES.length} pages found in nav.ts; has its format changed?`);
const FORBIDDEN = /status of 403/;

async function settle(page: import('@playwright/test').Page) {
  await page.locator('h1').first().waitFor();
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
}

test.describe('every page, as the finance controller', () => {
  for (const p of PAGES) {
    test(`${p.title} (${p.href}) loads cleanly`, async ({ page }) => {
      await signIn(page, 'controller');
      const w = watch(page);
      await page.goto(p.href);
      await settle(page);
      await expect(page.locator('[data-error-notice]')).toHaveCount(0);
      expect(w.apiFailures, 'API calls that failed').toEqual([]);
      expect(w.consoleErrors, 'console errors (including CSP violations)').toEqual([]);
      expect(w.external, 'requests that leave FinTrack').toEqual([]);
    });
  }
});

// Narrower roles see "not permitted" notices on pages outside their job, but nothing may crash or leak.
const ROLES: Who[] = ['auditor', 'apOfficer', 'dpo', 'maker'];
for (const who of ROLES) {
  test(`every page as ${who}: no server errors, no crashes, nothing external`, async ({ page }) => {
    test.setTimeout(PAGES.length * 15_000);
    await signIn(page, who);
    const w = watch(page);
    for (const p of PAGES) {
      await page.goto(p.href);
      await settle(page);
    }
    expect(w.apiFailures.filter((f) => f.status !== 403), 'API calls that failed other than "not permitted"').toEqual([]);
    expect(w.consoleErrors.filter((e) => !FORBIDDEN.test(e)), 'console errors').toEqual([]);
    expect(w.external).toEqual([]);
  });
}

test('signed-out visitors are sent to sign-in, and pages carry security headers', async ({ page }) => {
  const w = watch(page);
  const res = await page.goto('/login');
  const h = res!.headers();
  expect(h['content-security-policy']).toContain("default-src 'self'");
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(h['x-frame-options']).toBe('DENY');
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['x-powered-by']).toBeUndefined();
  await page.goto('/journals');
  await expect(page).toHaveURL(/\/login/);
  expect(w.consoleErrors).toEqual([]);
  expect(w.external).toEqual([]);
});
