import { expect, signIn, test, watch } from './fixtures';

/**
 * Fixed assets through the UI, on the UAT company (apps/api/scripts/uat): UAT cases FA-01 (one probe), FA-03 and
 * FA-05. The second ultrasound probe is left uncapitalised so Register vs ledger still has a difference to show.
 */
test.describe.serial('fixed assets', () => {
  test('the accountant capitalises an ultrasound probe from the supplier invoice; the chief accountant approves', async ({ page }) => {
    await signIn(page, 'maker');
    const w = watch(page);
    await page.goto('/assets');
    await expect(page.locator('tr', { hasText: 'FA-000001' })).toContainText('CT scanner, radiology');
    const line = page.getByLabel('Invoice line');
    await expect(line.locator('option', { hasText: 'SHL-90311 line 1' })).toHaveCount(1);
    await line.selectOption({ label: (await line.locator('option', { hasText: 'SHL-90311 line 1' }).textContent())! });
    await page.getByLabel('Category').selectOption({ label: 'Medical equipment (1600, 60 months)' });
    await page.getByLabel('Description').fill('Ultrasound probe 1');
    await page.getByLabel('Cost (base currency)').fill('621312');
    await page.getByLabel('In service from').fill('2026-10-25');
    await page.getByRole('button', { name: 'Capitalise for approval' }).click();
    const row = page.locator('tr', { hasText: 'Ultrasound probe 1' });
    await expect(row).toContainText('Awaiting approval');
    // The accountant cannot approve their own asset.
    await row.getByRole('button', { name: 'Approve' }).click();
    await expect(page.locator('[data-error-notice]')).toBeVisible();
    expect(w.apiFailures.filter((f) => f.status !== 403)).toEqual([]);
    expect(w.external).toEqual([]);

    await signIn(page, 'checker');
    await page.goto('/assets');
    await page.locator('tr', { hasText: 'Ultrasound probe 1' }).getByRole('button', { name: 'Approve' }).click();
    await expect(page.locator('tr', { hasText: 'Ultrasound probe 1' })).toContainText('In use');
    await page.locator('tr', { hasText: 'Ultrasound probe 1' }).getByRole('link').click();
    await expect(page.getByText('already on the cost account')).toBeVisible();
    await expect(page.getByRole('cell', { name: '2026-10' })).toBeVisible();
  });

  test('November depreciation: prepared by the accountant, approved and posted by the chief accountant', async ({ page }) => {
    await signIn(page, 'maker');
    const w = watch(page);
    await page.goto('/assets/depreciation');
    await page.getByLabel('Period').selectOption({ label: '2026-11 · open' });
    await expect(page.locator('tr', { hasText: 'FA-000001' })).toContainText('100,000.00');
    await expect(page.locator('tr', { hasText: 'Ultrasound probe 1' })).toContainText('12,693.47');
    await page.getByRole('button', { name: 'Prepare depreciation' }).click();
    await expect(page.locator('tr', { hasText: 'DEP-000001' })).toContainText('Draft');
    expect(w.apiFailures).toEqual([]);

    await signIn(page, 'checker');
    await page.goto('/assets/depreciation');
    await page.locator('tr', { hasText: 'DEP-000001' }).getByRole('button', { name: 'Approve & post' }).click();
    await expect(page.locator('tr', { hasText: 'DEP-000001' })).toContainText('Posted');
    await page.getByRole('button', { name: 'DEP-000001' }).click();
    await expect(page.getByRole('link', { name: 'Depreciation journal' })).toBeVisible();
  });

  test('register vs ledger and the close checklist show the probe still to be capitalised', async ({ page }) => {
    await signIn(page, 'controller');
    const w = watch(page);
    await page.goto('/assets/reconciliation');
    await page.getByLabel('As of').fill('2026-11-30');
    const cost = page.locator('tr', { hasText: '1600' }).first();
    await expect(cost).toContainText('621,312.00');
    await expect(page.locator('tr', { hasText: 'Ultrasound probe 1' })).toContainText('608,618.53');
    await page.goto('/close');
    await page.getByLabel('Period').selectOption({ label: '2026-11 · open' });
    await expect(page.getByTestId('close-item-DEPRECIATION')).toContainText('Depreciated by DEP-000001');
    await expect(page.getByTestId('close-item-ASSET_RECONCILIATION')).toContainText('1600 621312.00');
    expect(w.apiFailures).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });
});
