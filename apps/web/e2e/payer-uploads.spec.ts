import { readFileSync } from 'fs';
import path from 'path';
import { expect, signIn, test, watch } from './fixtures';

/**
 * Payer file uploads through the UI, on the UAT company, with the sample SHA files from the UAT pack:
 * UAT cases AR-08 (remittance advice) and AR-09 (claim status report), plus the templates.
 */
const FILES = path.resolve(__dirname, '..', '..', '..', 'docs', 'uat', 'files');
const file = (name: string, mimeType: string) => ({ name, mimeType, buffer: readFileSync(path.join(FILES, name)) });

test.describe.serial('payer file uploads', () => {
  test('templates for both kinds download as Excel and CSV', async ({ page }) => {
    await signIn(page, 'arOfficer');
    await page.goto('/ar/uploads');
    let dl = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Excel template' }).click();
    expect((await dl).suggestedFilename()).toBe('fintrack-remittance-template.xlsx');
    await page.getByRole('tab', { name: 'Claim status' }).click();
    dl = page.waitForEvent('download');
    await page.getByRole('button', { name: 'CSV template' }).click();
    expect((await dl).suggestedFilename()).toBe('fintrack-claim-status-template.csv');
  });

  test('AR-08: the AR officer uploads an SHA remittance advice; the debt manager applies it', async ({ page }) => {
    await signIn(page, 'arOfficer');
    const w = watch(page);
    await page.goto('/ar/uploads');
    await page.getByLabel('Payer').selectOption({ label: 'Social Health Authority (SHA)' });
    await page.getByLabel('File').setInputFiles(file('sha-remittance-2026-11-28.csv', 'text/csv'));
    await page.getByRole('button', { name: 'Upload and check' }).click();
    await page.waitForURL(/\/ar\/uploads\/[0-9a-f-]{36}$/);
    const url = page.url();
    await expect(page.getByText('Ignored: Patient Name, SHA Member No')).toBeVisible();
    const known = page.locator('tr', { hasText: 'NBO-INV-24102' });
    await expect(known).toContainText('Ok');
    await expect(known).toContainText('10,000.00');
    await expect(known).toContainText('Records claim SHA-CLM-1012 as partially approved');
    await expect(page.locator('tr', { hasText: 'NBO-INV-23988' })).toContainText('the money will stay unapplied');
    await expect(page.getByRole('button', { name: 'Cancel upload' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Apply' })).toHaveCount(0);

    // The same file a second time is refused.
    await page.goto('/ar/uploads');
    await page.getByLabel('Payer').selectOption({ label: 'Social Health Authority (SHA)' });
    await page.getByLabel('File').setInputFiles(file('sha-remittance-2026-11-28.csv', 'text/csv'));
    await page.getByRole('button', { name: 'Upload and check' }).click();
    await expect(page.locator('[data-error-notice], [role="alert"]').first()).toContainText('already uploaded');
    expect(w.apiFailures.filter((f) => f.status !== 409)).toEqual([]);
    expect(w.external).toEqual([]);

    await signIn(page, 'debtManager');
    await page.goto(url);
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByTestId('upload-result')).toContainText('Applied 10,000.00 to invoices; 1,200.00 left unapplied for follow-up. 1 claim decision(s) recorded.');
    await expect(page.locator('tr', { hasText: 'NBO-INV-24102' })).toContainText('Applied');
    await page.getByRole('link', { name: 'SHA-EFT-261128-07' }).click();
    await page.waitForURL(/\/ar\/remittances\/[0-9a-f-]{36}$/);
    await expect(page.getByText('1,200.00 unapplied').first()).toBeVisible();
  });

  test('AR-09: the claims officer uploads an SHA claim status report; the claims manager applies it', async ({ page }) => {
    await signIn(page, 'claimsOfficer');
    const w = watch(page);
    await page.goto('/ar/uploads');
    await page.getByRole('tab', { name: 'Claim status' }).click();
    await page.getByLabel('Payer').selectOption({ label: 'Social Health Authority (SHA)' });
    await page.getByLabel('File').setInputFiles(file('sha-claim-status-2026-11-30.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
    await page.getByRole('button', { name: 'Upload and check' }).click();
    await page.waitForURL(/\/ar\/uploads\/[0-9a-f-]{36}$/);
    const url = page.url();
    await expect(page.locator('tr', { hasText: 'SHA-CLM-0944' })).toContainText('Records claim SHA-CLM-0944 as approved: approved 14,900.00, rejected 0.00');
    await expect(page.locator('tr', { hasText: 'SHA-CLM-0901' })).toContainText('cannot become approved');
    await expect(page.locator('tr', { hasText: 'SHA-CLM-0999' })).toContainText('not found');
    expect(w.apiFailures).toEqual([]);

    await signIn(page, 'claimsManager');
    await page.goto(url);
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByTestId('upload-result')).toContainText('1 claim decision(s) and 0 status change(s) recorded; 2 row(s) skipped.');
    await expect(page.locator('tr', { hasText: 'SHA-CLM-0944' })).toContainText('now approved');
    await page.goto('/ar/claims');
    await expect(page.locator('tr', { hasText: 'SHA-CLM-0944' })).toContainText('Approved');
    expect(w.consoleErrors).toEqual([]);
  });
});
