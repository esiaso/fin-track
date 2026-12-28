import { expect, signIn, test, tokens, watch } from './fixtures';

// Built by the UAT company: one reclassification entered twice, five days apart, found by the November analysis.
test.describe.serial('finance intelligence', () => {
  let finding = '';

  test('the dashboard shows every section and leads to a finding and its source journals', async ({ page }) => {
    await signIn(page, 'controller');
    const w = watch(page);
    await page.goto('/intelligence');
    for (const h of ['Findings to look at first', 'Revenue and expenditure', 'Forecast liquidity', 'Cash-flow forecast', 'Collection performance', 'Budget utilisation', 'Receivables ageing', 'Payables ageing', 'Departmental performance'])
      await expect(page.getByRole('heading', { name: h, exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'All findings' }).click();
    await page.getByLabel('Category').selectOption('DUPLICATE_TRANSACTION');
    await page.getByRole('link', { name: /same journal|entered twice|journal/i }).first().click();
    await expect(page.getByRole('heading', { name: 'Recommended action' })).toBeVisible();
    finding = new URL(page.url()).pathname;
    await expect(page.getByRole('row').filter({ hasText: 'To check' })).toHaveCount(1);
    await expect(page.getByRole('row').filter({ hasText: 'For comparison' })).toHaveCount(1);
    await page.getByRole('row').filter({ hasText: 'To check' }).getByRole('link').click();
    await expect(page).toHaveURL(/\/journals\//);
    await expect(page.getByText('Ward income posted to other services, moved').first()).toBeVisible();
    expect(w.apiFailures).toEqual([]);
    expect(w.consoleErrors).toEqual([]);
    expect(w.external).toEqual([]);
  });

  test('the person who entered the journal cannot investigate it', async ({ page }) => {
    await signIn(page, 'maker');
    await page.goto(finding);
    await expect(page.getByText('someone else must investigate')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Take this finding' })).toHaveCount(0);
  });

  test('an officer who had no part in it investigates and closes it', async ({ page }) => {
    await signIn(page, 'controller');
    await page.goto(finding);
    await page.getByRole('button', { name: 'Take this finding' }).click();
    await page.getByRole('button', { name: 'Start investigating' }).click();
    await page.getByLabel('Outcome').selectOption('CONFIRMED');
    await page.getByLabel('What you found and what was done about it').fill('Entered twice; a reversal is being prepared.');
    await page.getByRole('button', { name: /Close finding|Send for review/ }).click();
    await expect(page.getByText('Confirmed: something was wrong')).toBeVisible();
    await expect(page.getByText(tokens().users.controller.name).first()).toBeVisible();
  });

  test('the dashboard keeps to what an AP officer may read', async ({ page }) => {
    await signIn(page, 'apOfficer');
    await page.goto('/intelligence');
    await expect(page.getByRole('heading', { name: 'Payables ageing' })).toBeVisible();
    for (const h of ['Forecast liquidity', 'Collection performance', 'Receivables ageing']) await expect(page.getByRole('heading', { name: h, exact: true })).toHaveCount(0);
  });
});
