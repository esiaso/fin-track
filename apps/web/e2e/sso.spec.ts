import { expect, test, tokens } from './fixtures';

/**
 * SynergyOne sign-in end to end, against the development stand-in provider CI runs on port 4400: the browser goes to
 * the provider, comes back with a code, FinTrack opens a session, and signing out ends it.
 */
test('signs in through SynergyOne and signs out again', async ({ page, request }) => {
  const config = await (await request.get(`${process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1'}/auth/config`)).json();
  test.skip(!config.enabled, 'single sign-on is not configured for this run (OIDC_ISSUER)');
  const controller = tokens().users.controller;

  await page.goto('/cash');
  await expect(page).toHaveURL(/\/login\?next=%2Fcash|\/login\?next=\/cash/);
  await page.getByRole('button', { name: /Continue with SynergyOne ID/ }).click();
  // at the provider
  await expect(page.getByRole('heading', { name: 'SynergyOne sign-in' })).toBeVisible();
  await page.getByLabel('Email').fill(controller.email);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // back in FinTrack, on the page first asked for, with no code left in the address bar
  await page.waitForURL(/\/cash$/);
  await expect(page.locator('h1').first()).toBeVisible();
  const token = await page.evaluate(() => window.localStorage.getItem('fintrack.token'));
  expect(token).toBeTruthy();
  expect(JSON.parse(Buffer.from(token!.split('.')[1], 'base64url').toString()).sid).toBeTruthy();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);
  expect(await page.evaluate(() => window.localStorage.getItem('fintrack.token'))).toBeNull();
  // the session is over on the server too
  const me = await request.get(`${process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1'}/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
  expect(me.status()).toBe(401);
});

test('a person FinTrack does not know is told so, and gets no session', async ({ page, request }) => {
  const config = await (await request.get(`${process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1'}/auth/config`)).json();
  test.skip(!config.enabled, 'single sign-on is not configured for this run (OIDC_ISSUER)');
  await page.goto('/login');
  await page.getByRole('button', { name: /Continue with SynergyOne ID/ }).click();
  await page.getByLabel('Email').fill('visitor@example.com');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('You do not have a FinTrack account')).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem('fintrack.token'))).toBeNull();
});
