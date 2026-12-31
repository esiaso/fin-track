import { expect, signIn, test } from './fixtures';

const pages = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'Pages' });
const firstCell = (page: import('@playwright/test').Page) => page.locator('main tbody tr td').first();

test.beforeEach(async ({ page }) => {
  await signIn(page, 'controller');
});

test('journals come in numbered pages, and Back returns to the page a journal was opened from', async ({ page }) => {
  await page.goto('/journals');
  await expect(page.locator('main tbody tr')).toHaveCount(25);
  await expect(pages(page)).toContainText(/1–25 of \d+ journals/);
  const newest = await firstCell(page).innerText();

  await pages(page).getByRole('button', { name: 'Page 2', exact: true }).click();
  await expect(pages(page)).toContainText(/26–50 of/);
  await expect(pages(page).getByRole('button', { name: 'Page 2', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(firstCell(page)).not.toHaveText(newest);
  // Reading starts at the top of the new page.
  await expect(page.locator('main thead')).toBeInViewport();
  const onPage2 = await firstCell(page).innerText();

  await firstCell(page).getByRole('link').click();
  await expect(page).toHaveURL(/\/journals\/[0-9a-f-]{36}$/);
  await page.goBack();
  await expect(pages(page)).toContainText(/26–50 of/);
  await expect(firstCell(page)).toHaveText(onPage2);

  // A filter starts again at page 1; the menu opens the plain list.
  await page.getByRole('button', { name: 'Posted', exact: true }).click();
  await expect(page).toHaveURL(/\/journals\?status=POSTED$/);
  await expect(pages(page)).toContainText(/1–25 of/);

  // Search looks through every page; the menu link clears it.
  const number = (await firstCell(page).innerText()).trim();
  await page.getByLabel('Search journals').fill(number);
  await expect(page.locator('main tbody tr')).toHaveCount(1);
  await expect(firstCell(page)).toHaveText(number);
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Journals', exact: true }).click();
  await expect(page.getByLabel('Search journals')).toHaveValue('');
  await expect(page.locator('main tbody tr')).toHaveCount(25);
});

test('the oldest audit entry can be reached, and rows per page is remembered', async ({ page }) => {
  await page.goto('/audit');
  const last = pages(page).getByRole('button', { name: /^Page \d+$/ }).last();
  await last.click();
  await expect(page.locator('main tbody tr').last().locator('td').first()).toHaveText('1');
  await expect(pages(page).getByRole('button', { name: 'Next page' })).toBeDisabled();

  await pages(page).getByLabel('Rows per page').selectOption('50');
  await expect(pages(page)).toContainText(/1–50 of/);
  await page.goto('/journals');
  await expect(page.locator('main tbody tr')).toHaveCount(50);
});

test('an address with a page that no longer exists opens the last page', async ({ page }) => {
  await page.goto('/journals?page=9999');
  await expect(pages(page).getByRole('button', { name: 'Next page' })).toBeDisabled();
  await expect(page.locator('main tbody tr td a').first()).toBeVisible();
});

test('a list loaded in full is paged on screen, and a short list has no pages', async ({ page }) => {
  await page.goto('/fx/rates');
  await expect(pages(page)).toContainText(/1–25 of \d+ rates/);
  await pages(page).getByRole('button', { name: 'Next page' }).click();
  await expect(pages(page)).toContainText(/26–/);
  await page.goto('/ap/exceptions');
  await expect(page.locator('main tbody tr').first()).toBeVisible();
  await expect(pages(page)).toHaveCount(0);
});
