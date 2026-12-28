import { expect, signIn, test, watch } from './fixtures';

/**
 * Month-end close through the UI, on the UAT company (apps/api/scripts/uat): UAT cases CL-02, CL-03 (sign-off) and
 * CL-04. November is not soft-closed here, so the other browser tests can still post into it.
 */
test.describe.serial('month-end close', () => {
  test('received-not-invoiced accrual: the accountant prepares, the chief accountant approves and posts', async ({ page }) => {
    await signIn(page, 'maker');
    const w = watch(page);
    await page.goto('/close/accruals');
    await page.getByLabel('Period').selectOption({ label: '2026-11 · open' });
    await expect(page.locator('tr', { hasText: 'PO-2003/1' })).toContainText('Haematology reagent kits');
    await expect(page.locator('tr', { hasText: 'PO-2003/1' })).toContainText('87,000.00');
    await page.getByRole('button', { name: 'Prepare accrual' }).click();
    const run = page.locator('tr', { hasText: 'ACR-000001' });
    await expect(run).toContainText('Draft');
    // The accountant has no approval right.
    await run.getByRole('button', { name: 'Approve & post' }).click();
    await expect(page.locator('[data-error-notice]')).toBeVisible();
    expect(w.apiFailures.filter((f) => f.status !== 403)).toEqual([]);
    expect(w.external).toEqual([]);

    await signIn(page, 'checker');
    await page.goto('/close/accruals');
    await page.getByLabel('Period').selectOption({ label: '2026-11 · open' });
    await page.locator('tr', { hasText: 'ACR-000001' }).getByRole('button', { name: 'Approve & post' }).click();
    await expect(page.locator('tr', { hasText: 'ACR-000001' })).toContainText('Posted');
    await page.getByRole('button', { name: 'ACR-000001' }).click();
    await expect(page.getByRole('link', { name: 'Reversal journal' })).toBeVisible();
  });

  test('the controller reviews the November checklist and signs off the dead-lettered duplicate with a reason', async ({ page }) => {
    await signIn(page, 'controller');
    const w = watch(page);
    await page.goto('/close');
    await page.getByLabel('Period').selectOption({ label: '2026-11 · open' });
    const accrual = page.getByTestId('close-item-GRNI_ACCRUAL');
    await expect(accrual).toContainText('Accrued by ACR-000001');
    await expect(accrual).toContainText('Passed');
    await expect(page.getByTestId('close-item-AP_RECONCILIATION')).toContainText('Passed');
    await expect(page.getByRole('button', { name: 'Soft close 2026-11' })).toBeDisabled();

    const dead = page.getByTestId('close-item-INTEGRATION_FAILURES');
    await expect(dead).toContainText('Needs attention');
    await dead.getByRole('button').first().click();
    await expect(dead).toContainText('KMS-8902');
    await dead.getByLabel('Controller sign-off reason').fill('Duplicate of KMS-8902, correctly refused');
    await dead.getByRole('button', { name: 'Sign off' }).click();
    await expect(dead).toContainText('Signed off');
    await expect(dead).toContainText('Duplicate of KMS-8902, correctly refused');
    await expect(page.getByRole('heading', { name: 'Sign-off history' })).toBeVisible();
    expect(w.apiFailures).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });

  test('income statement by facility and a balancing balance sheet', async ({ page }) => {
    await signIn(page, 'controller');
    const w = watch(page);
    await page.goto('/reports/income-statement');
    await page.getByLabel('Period').selectOption({ label: '2026-11' });
    await expect(page.getByText('Surplus (deficit) for the period')).toBeVisible();
    await expect(page.locator('tr', { hasText: '6000' }).first()).toBeVisible();
    await page.getByLabel('Facility').selectOption({ index: 1 });
    await expect(page.getByText('Surplus (deficit) for the period')).toBeVisible();

    await page.goto('/reports/balance-sheet');
    await page.getByLabel('As at').fill('2026-11-30');
    await expect(page.getByText('Balanced', { exact: true })).toBeVisible();
    await expect(page.locator('tr', { hasText: 'Goods and Services Received Not Invoiced' })).toBeVisible();
    await expect(page.getByText('Accumulated surplus not yet closed to retained earnings')).toBeVisible();
    expect(w.apiFailures).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
  });
});
