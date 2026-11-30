import { expect, signIn, test, watch } from './fixtures';

/**
 * Accounts payable through the UI, on the UAT company (apps/api/scripts/uat): the AP officer prepares a payment run,
 * cannot approve it, the chief accountant approves, treasury releases it and records the bank's confirmation.
 */
test('a supplier payment run needs a preparer, an approver and a releaser', async ({ browser }) => {
  const officer = await browser.newContext();
  const op = await officer.newPage();
  await signIn(op, 'apOfficer');
  const ow = watch(op);
  await op.goto('/ap/payment-runs/new');
  await op.locator('input[type=date]').first().fill('2026-12-31'); // invoices due by
  const row = op.locator('tr', { hasText: /KMS-8902/ });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Full' }).click();
  await op.getByRole('button', { name: 'Create run' }).click();
  await op.waitForURL(/\/ap\/payment-runs\/[0-9a-f-]{36}$/);
  const url = op.url();
  await op.getByRole('button', { name: 'Approve' }).click();
  await expect(op.locator('[data-error-notice]')).toBeVisible(); // not by the person who prepared it
  expect(ow.consoleErrors.filter((e) => !/status of 4\d\d/.test(e))).toEqual([]);
  await officer.close();

  const chief = await browser.newContext();
  const cp = await chief.newPage();
  await signIn(cp, 'checker');
  await cp.goto(url);
  await cp.getByRole('button', { name: 'Approve' }).click();
  await expect(cp.getByRole('button', { name: 'Release to bank' })).toBeVisible();
  await chief.close();

  const treasury = await browser.newContext();
  const tp = await treasury.newPage();
  await signIn(tp, 'treasury');
  const tw = watch(tp);
  await tp.goto(url);
  await tp.getByRole('button', { name: 'Release to bank' }).click();
  const item = tp.locator('tr', { hasText: /KMS-8902/ });
  await item.getByPlaceholder('Ref / reason').fill('FT26334XYZ');
  await item.getByRole('button', { name: 'Paid' }).click();
  await expect(tp.getByText('COMPLETED').first()).toBeVisible();
  await expect(tp.locator('[data-error-notice]')).toHaveCount(0);
  expect(tw.apiFailures).toEqual([]);
  await treasury.close();
});
