import { expect, signIn, test, watch } from './fixtures';

/**
 * Access changes through the UI, on the UAT company: the System Administrator's requests wait for someone else, the
 * Finance Controller sees role conflicts before deciding, and an approved grant shows on the person at once.
 */
test('the administrator asks, the controller approves, and conflicts are shown first', async ({ browser }) => {
  const adminCtx = await browser.newContext();
  const admin = await adminCtx.newPage();
  await signIn(admin, 'admin');
  await admin.goto('/access/requests');
  const starterRow = admin.getByRole('row', { name: /Wanjiru New AP Officer/ });
  await expect(starterRow.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(starterRow.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await adminCtx.close();

  const page = await browser.newPage();
  await signIn(page, 'controller');
  const w = watch(page);
  await page.goto('/access/requests');
  const faithRow = page.getByRole('row', { name: /Faith AP Officer/ });
  await expect(faithRow.getByText(/Conflicts with AP officer/i)).toBeVisible();
  await expect(faithRow.getByRole('button', { name: 'Reject' })).toBeDisabled();

  const row = page.getByRole('row', { name: /Wanjiru New AP Officer/ }).filter({ has: page.getByRole('button', { name: 'Approve' }) });
  await row.getByRole('button', { name: 'Approve' }).click();
  await expect(row).toHaveCount(0);
  await page.goto('/access/users');
  await page.getByLabel('Search people').fill('Wanjiru New');
  await page.getByText('Wanjiru New AP Officer').first().click();
  await expect(page.getByText('AP officer', { exact: true }).first()).toBeVisible();
  expect(w.apiFailures).toEqual([]);
  expect(w.consoleErrors).toEqual([]);
  expect(w.external).toEqual([]);
});
