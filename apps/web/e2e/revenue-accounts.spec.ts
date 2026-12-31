import { expect, signIn, test } from './fixtures';

test('the finance controller changes where a service posts, and an AP officer cannot', async ({ page }) => {
  await signIn(page, 'controller');
  await page.goto('/revenue-accounts');
  const imaging = page.getByLabel('Revenue account for Imaging');
  await expect(imaging.locator('option:checked')).toHaveText('4030 · Revenue - Imaging');
  await imaging.selectOption({ label: '4010 · Revenue - Laboratory' });
  await page.waitForLoadState('networkidle');
  await page.reload();
  await expect(imaging.locator('option:checked')).toHaveText('4010 · Revenue - Laboratory');
  await imaging.selectOption({ label: '4030 · Revenue - Imaging' });
  await expect(imaging.locator('option:checked')).toHaveText('4030 · Revenue - Imaging');
  await page.waitForLoadState('networkidle');

  await signIn(page, 'apOfficer');
  await page.goto('/revenue-accounts');
  await expect(page.locator('h1').first()).toBeVisible();
  await expect(page.getByLabel('Revenue account for Imaging')).toHaveCount(0);
});
