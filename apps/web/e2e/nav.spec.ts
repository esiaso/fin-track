import { expect, signIn, test } from './fixtures';

// The sidebar is grouped by module into collapsible sections, and lists only what the user's roles allow.
const sidebar = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'Main' });
const section = (page: import('@playwright/test').Page, label: string) => sidebar(page).getByRole('button', { name: label, exact: true });

test('the AP officer sees payables, not payroll, privacy or access administration', async ({ page }) => {
  await signIn(page, 'apOfficer');
  await page.goto('/ap/invoices');
  await expect(section(page, 'Accounts payable')).toHaveAttribute('aria-expanded', 'true');
  await expect(sidebar(page).getByRole('link', { name: 'Supplier invoices' })).toHaveAttribute('aria-current', 'page');
  for (const hidden of ['Payroll liabilities', "Doctors' fees", 'Data protection', 'Performance', 'Cash & bank'])
    await expect(section(page, hidden)).toHaveCount(0);
  await section(page, 'Control').click();
  await expect(sidebar(page).getByRole('link', { name: 'Settings' })).toBeVisible();
  await expect(sidebar(page).locator('[data-nav-group="control"] a')).toHaveCount(1);
});

test('sections collapse and expand, and stay as the user left them', async ({ page }) => {
  await signIn(page, 'controller');
  await page.goto('/');
  const payroll = section(page, 'Payroll liabilities');
  const link = sidebar(page).getByRole('link', { name: 'Payroll batches' });
  await expect(payroll).toHaveAttribute('aria-expanded', 'false');
  await expect(link).not.toBeVisible();
  await payroll.click();
  await expect(payroll).toHaveAttribute('aria-expanded', 'true');
  await expect(link).toBeVisible();
  await page.reload();
  await expect(section(page, 'Payroll liabilities')).toHaveAttribute('aria-expanded', 'true');
  await section(page, 'Payroll liabilities').click();
  await expect(link).not.toBeVisible();
});

test('the data protection officer only sees privacy and the control pages they hold', async ({ page }) => {
  await signIn(page, 'dpo');
  await page.goto('/');
  const labels = await sidebar(page).getByRole('button').allInnerTexts();
  expect(labels.map((l) => l.trim().toLowerCase())).toEqual(['data protection', 'control']);
  await section(page, 'Control').click();
  await expect(sidebar(page).getByRole('link', { name: 'Audit trail' })).toBeVisible();
  await expect(sidebar(page).getByRole('link', { name: 'Integration inbox' })).toHaveCount(0);
});
