import { expect, signIn, test, watch } from './fixtures';

/** Maker-checker through the UI: the accountant drafts and validates, cannot approve, and the chief accountant approves and posts. */
test('a manual journal goes from draft to posted with a second person approving', async ({ browser }) => {
  const description = `E2E accrual ${Date.now()}`;

  // Maker
  const maker = await browser.newContext();
  const mp = await maker.newPage();
  await signIn(mp, 'maker');
  const mw = watch(mp);
  await mp.goto('/journals/new');
  await mp.locator('#journalDate').fill('2026-11-15');
  await mp.locator('#description').fill(description);
  const selects = mp.locator('form select:not(#currency)'); // account per line
  await expect(selects.first().locator('option')).not.toHaveCount(1); // accounts loaded
  const values = await selects.first().locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
  await selects.nth(0).selectOption(values[0]);
  await selects.nth(1).selectOption(values[1]);
  await mp.getByPlaceholder('Debit').nth(0).fill('1250.50');
  await mp.getByPlaceholder('Credit').nth(1).fill('1250.50');
  await expect(mp.getByText('Balanced', { exact: true })).toBeVisible();
  await mp.getByRole('button', { name: 'Save draft' }).click();
  await mp.waitForURL(/\/journals\/[0-9a-f-]{36}$/);
  const url = mp.url();
  await expect(mp.getByText('DRAFT').first()).toBeVisible();
  await mp.getByRole('button', { name: 'Validate' }).click();
  await expect(mp.getByRole('button', { name: 'Approve' })).toBeVisible();
  // the maker cannot approve their own journal
  await mp.getByRole('button', { name: 'Approve' }).click();
  await expect(mp.locator('[data-error-notice]')).toBeVisible();
  expect(mw.consoleErrors.filter((e) => !/status of 403/.test(e))).toEqual([]);
  await maker.close();

  // Checker
  const checker = await browser.newContext();
  const cp = await checker.newPage();
  await signIn(cp, 'checker');
  const cw = watch(cp);
  await cp.goto(url);
  await cp.getByRole('button', { name: 'Approve' }).click();
  await cp.getByRole('button', { name: 'Post to ledger' }).click();
  await expect(cp.getByText('POSTED').first()).toBeVisible();
  await expect(cp.locator('[data-error-notice]')).toHaveCount(0);
  expect(cw.apiFailures).toEqual([]);
  expect(cw.consoleErrors).toEqual([]);

  // It appears in the journal list
  await cp.goto('/journals');
  await cp.getByLabel('Search journals').fill(description);
  await expect(cp.getByText(description)).toBeVisible();
  await checker.close();
});
