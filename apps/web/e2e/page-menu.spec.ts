import { expect, signIn, test } from './fixtures';

const LONG_PAGE = '/intelligence';
const menu = (page: import('@playwright/test').Page) => page.getByRole('navigation', { name: 'On this page' });
const card = (page: import('@playwright/test').Page, title: string) => page.locator(`.card:has(> [data-section="${title}"])`);

test.beforeEach(async ({ page }) => {
  await signIn(page, 'controller');
});

test('a long page lists its sections on the right, jumps to them and marks the one being read', async ({ page }) => {
  await page.goto(LONG_PAGE);
  for (const title of ['Findings to look at first', 'Budget utilisation', 'Departmental performance']) {
    await expect(menu(page).getByRole('button', { name: title })).toBeVisible();
  }
  // Same sections, same order as the page.
  const onPage = await page.locator('main [data-section]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.section));
  expect(await menu(page).locator('li button[title]').evaluateAll((els) => els.map((e) => e.getAttribute('title')))).toEqual(onPage);

  const budget = menu(page).getByRole('button', { name: 'Budget utilisation' });
  await budget.click();
  await expect(budget).toHaveAttribute('aria-current', 'location');
  await expect(card(page, 'Budget utilisation')).toBeFocused();
  // Just below the sticky header, not under it.
  await expect.poll(async () => Math.round((await card(page, 'Budget utilisation').boundingBox())!.y)).toBe((await page.locator('header').boundingBox())!.height + 16);

  // Scrolling by hand moves the mark.
  await page.mouse.move(700, 500);
  await page.mouse.wheel(0, -5000);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(menu(page).locator('[aria-current]')).toHaveCount(0);
  await page.mouse.wheel(0, 500);
  await expect(menu(page).locator('[aria-current]')).toHaveText('Findings to look at first');

  await menu(page).getByRole('button', { name: 'Back to top' }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});

test('the menu can be hidden, stays hidden, and still opens from its tab', async ({ page }) => {
  await page.goto(LONG_PAGE);
  await menu(page).getByRole('button', { name: 'Hide page menu' }).click();
  await expect(menu(page)).toHaveCount(0);
  await page.reload();
  const tab = page.getByRole('button', { name: 'On this page' });
  await tab.click();
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(tab).toBeFocused();
  await tab.click();
  await menu(page).getByRole('button', { name: 'Keep page menu open' }).click();
  await expect(tab).toHaveCount(0);
  await expect(menu(page)).toBeVisible();
});

test('on a phone the menu opens from the tab and closes after a choice', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(LONG_PAGE);
  await expect(menu(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'On this page' }).click();
  await menu(page).getByRole('button', { name: 'Payables ageing' }).click();
  await expect(menu(page)).toHaveCount(0);
  await expect(card(page, 'Payables ageing')).toBeInViewport();
});

test('the header rows of a long statement are in the menu too', async ({ page }) => {
  // A narrow window, where the page header wraps and is taller.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/reports/cash-flow');
  await page.getByRole('button', { name: 'On this page' }).click();
  await expect(menu(page).getByRole('button', { name: 'Cash flow statement' })).toBeVisible();
  await menu(page).getByRole('button', { name: 'Financing activities' }).click();
  const header = (await page.locator('header').boundingBox())!.height;
  await expect.poll(async () => Math.round((await page.locator('[data-subsection="Financing activities"]').boundingBox())!.y)).toBe(header + 16);
});

test('a short page has no menu', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 4000 });
  await page.goto('/journals/new');
  await expect(page.locator('main [data-section]')).toHaveCount(2);
  await expect(menu(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'On this page' })).toHaveCount(0);
});
