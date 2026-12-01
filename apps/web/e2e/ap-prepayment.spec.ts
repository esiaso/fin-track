import { expect, signIn, test, watch } from './fixtures';

/**
 * UAT case AP-06 through the UI, on the UAT company (apps/api/scripts/uat): the AP officer applies the contractor's
 * paid mobilisation advance to its first certificate. Applying more than was paid is refused.
 */
test('a paid supplier prepayment is applied to the supplier invoice, never more than was paid', async ({ page }) => {
  await signIn(page, 'apOfficer');
  const w = watch(page);
  await page.goto('/ap/prepayments');
  const row = page.locator('tr', { hasText: 'ADV-000001' });
  await expect(row).toContainText('Jenga Builders');
  await row.getByRole('button', { name: 'Open' }).click();

  const invoice = page.getByLabel('Invoice to apply to');
  await expect(invoice.locator('option', { hasText: 'JBL-IPC-01' })).toHaveCount(1);
  await invoice.selectOption({ label: (await invoice.locator('option', { hasText: 'JBL-IPC-01' }).textContent())! });
  await page.getByLabel('Amount to apply').fill('580000.01');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.locator('[data-error-notice]')).toContainText(/paid and not yet applied/);

  await page.getByLabel('Amount to apply').fill('580000');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(page.getByText('Applied to', { exact: true })).toBeVisible();
  await expect(row).toContainText(/0\.00/);
  expect(w.apiFailures.filter((f) => f.status !== 409)).toEqual([]);
  expect(w.external).toEqual([]);

  await page.goto('/ap/invoices');
  await page.locator('a', { hasText: 'JBL-IPC-01' }).first().click();
  await expect(page.getByText('prepayment applied')).toBeVisible();
});
