import { randomUUID } from 'crypto';
import { expect, signIn, test, tokens, watch } from './fixtures';

/**
 * Username and password sign-in end to end: the administrator gives a person a username and asks for a password, the controller
 * approves and sees the temporary one, and the person replaces it at first sign-in.
 */
test('a person gets a temporary password, chooses their own and signs in with it', async ({ browser }) => {
  const { name, email } = tokens().users.auditor;
  const username = `audit-${randomUUID().slice(0, 8)}`;
  const own = 'maize-river-41-lamp';

  const admin = await (await browser.newContext()).newPage();
  await signIn(admin, 'admin');
  await admin.goto('/access/users');
  await admin.getByLabel('Search people').fill(email);
  await admin.getByRole('row', { name: new RegExp(email) }).click();
  await expect(admin.getByRole('heading', { name })).toBeVisible();
  await admin.locator('#acc-username').fill(username);
  await admin.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(admin.getByRole('row', { name: new RegExp(username) })).toBeVisible();
  await admin.locator('#acc-reason').fill('New starter');
  await admin.getByRole('button', { name: 'Ask for a password' }).click();
  await expect(admin.getByRole('row', { name: /1 awaiting approval/ })).toBeVisible();
  await admin.context().close();

  const controller = await (await browser.newContext()).newPage();
  await signIn(controller, 'controller');
  await controller.goto('/access/requests');
  const waiting = controller.getByRole('row', { name: new RegExp(email) }).filter({ has: controller.getByRole('button', { name: 'Approve' }) });
  await waiting.getByRole('button', { name: 'Approve' }).click();
  await expect(controller.getByText(`Temporary password for ${name}`)).toBeVisible();
  const temporary = (await controller.locator('.select-all').textContent())!;
  await controller.context().close();

  const page = await (await browser.newContext()).newPage();
  const w = watch(page);
  await page.goto('/journals');
  await page.waitForURL(/\/login\?next=/);
  await page.getByLabel('Username or email').fill(username);
  await page.getByLabel('Password', { exact: true }).fill(temporary);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('New password', { exact: true }).fill(own);
  await page.getByLabel('New password again').fill(own);
  await page.getByRole('button', { name: 'Save and sign in' }).click();
  await page.waitForURL(/\/journals$/);
  await page.getByRole('link', { name: 'My account' }).click();
  await expect(page.getByText('Change your password')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login$/);
  expect(w.consoleErrors).toEqual([]);
  expect(w.apiFailures).toEqual([]);
  expect(w.external).toEqual([]);

  await page.getByLabel('Username or email').fill(username);
  await page.getByLabel('Password', { exact: true }).fill('not-my-password-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'username or password is not right' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(own);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((u) => u.pathname === '/');
  await page.context().close();
});
