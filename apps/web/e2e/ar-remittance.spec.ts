import { expect, signIn, test, watch } from './fixtures';

/**
 * Receivables through the UI, on the UAT company: an unmatched corporate payment is applied to invoice lines; asking
 * for more than was received is refused, and what is left stays unapplied.
 */
test('an unmatched remittance is applied to invoice lines, never beyond what was received', async ({ page }) => {
  await signIn(page, 'arOfficer');
  const w = watch(page);
  await page.goto('/ar/remittances');
  await page.getByText(/KPC-EFT-118230/).first().click();
  await page.waitForURL(/\/ar\/remittances\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { name: 'Allocate manually' })).toBeVisible();
  const box = page.getByLabel(/Amount for NBO-INV-24150/).first();

  await box.fill('25000.00'); // more than the 10,000 received
  await page.getByRole('button', { name: 'Allocate' }).click();
  await expect(page.locator('[data-error-notice]')).toBeVisible();

  await box.fill('6000.00');
  await page.getByRole('button', { name: 'Allocate' }).click();
  await expect(page.getByText('4,000.00 unapplied')).toBeVisible();
  await expect(page.getByText('Applied').first()).toBeVisible();
  expect(w.consoleErrors.filter((e) => !/status of 4\d\d/.test(e))).toEqual([]);
  expect(w.external).toEqual([]);
});
