import { expect, signIn, test, tokens, watch } from './fixtures';

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api/v1';

/**
 * Banking adapters (Increment 27) on the UAT company: treasury sends a released supplier run to Equity Bank (stub),
 * the bank's answers are applied to the run, the statement is fetched, and the M-PESA paybill payments Daraja (the
 * test double) confirmed are shown against their receipts. The M-PESA connection passes its go-live checks for the
 * sandbox, including a live sign-in test.
 */
test('treasury sends a run to the bank, follows the results and fetches the statement', async ({ page, request }) => {
  const u = await signIn(page, 'treasury');
  const w = watch(page);
  const headers = { Authorization: `Bearer ${u.token}` };

  await page.goto('/cash/bank-connections');
  await expect(page.getByTestId('connection-EQ-OPS')).toContainText('Equity Bank (stub)');
  await expect(page.getByTestId('connection-MPESA-PB')).toContainText('M-PESA (Daraja)');
  await page.getByTestId('connection-MPESA-PB').click();
  await expect(page.getByText('Consumer key, Consumer secret, Security credential')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Register paybill URLs' })).toHaveCount(0); // cash approvers only
  // Go-live checks: the sandbox connection is ready; the live test signs in to Daraja and reaches FinTrack.
  await expect(page.getByTestId('go-live-checks')).toContainText('Ready');
  await page.getByRole('button', { name: 'Test sign-in and callback address' }).click();
  await expect(page.getByTestId('check-signIn')).toHaveAttribute('data-ok', 'true');
  await expect(page.getByTestId('check-reachable')).toHaveAttribute('data-ok', 'true');

  // The released run the UAT build left for the bank: Crown Healthcare and Surgipharm.
  const runs = (await (await request.get(`${API}/ap/payment-runs?companyId=${tokens().companyId}`, { headers })).json()) as { id: string; status: string }[];
  let runId = '';
  for (const r of runs.filter((x) => x.status === 'EXECUTING')) {
    const full = (await (await request.get(`${API}/ap/payment-runs/${r.id}`, { headers })).json()) as { items: { invoice: { invoiceNumber: string } }[] };
    if (full.items.some((i) => /^CHK-27001/.test(i.invoice.invoiceNumber))) runId = r.id;
  }
  expect(runId).not.toBe('');
  await page.goto(`/ap/payment-runs/${runId}`);
  await page.getByRole('button', { name: 'Send to bank' }).click();
  await expect(page.getByTestId('send-result')).toContainText('Sent 2: 2 accepted, 0 refused');

  await page.goto('/cash/bank-connections');
  await page.getByTestId('connection-EQ-OPS').click();
  await page.getByRole('button', { name: 'Check payments now' }).click();
  await expect(page.getByTestId('connection-message')).toContainText(/Checked \d+/);
  await page.goto(`/ap/payment-runs/${runId}`);
  await expect(page.locator('[data-testid^="transfer-"]', { hasText: 'CHK-27001' })).toContainText('Paid');
  await expect(page.locator('[data-testid^="transfer-"]', { hasText: 'SPH-27002' })).toContainText('Beneficiary account closed');
  await expect(page.getByText('COMPLETED').first()).toBeVisible();

  await page.goto('/cash/bank-connections');
  await page.getByTestId('connection-EQ-OPS').click();
  await page.getByRole('button', { name: 'Fetch statement' }).click();
  await expect(page.getByTestId('connection-message')).toContainText(/Statement EQ-.* imported with 1 line/);

  await page.goto('/cash/mpesa-collections');
  await expect(page.locator('[data-testid^="c2b-"]')).toHaveCount(3);
  await expect(page.getByText('Amount differs')).toBeVisible();
  await page.getByLabel('Only those without a matching receipt').check();
  await expect(page.locator('[data-testid^="c2b-"]')).toHaveCount(2);

  expect(w.consoleErrors).toEqual([]);
  expect(w.apiFailures).toEqual([]);
});
