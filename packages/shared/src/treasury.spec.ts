import { d } from './money';
import { CashierSessionClosedPayload, forecastAccuracy, prioritisePayments, resolveRule, ruleValueProblem, runwayDays, varianceKind } from './treasury';

describe('rules table', () => {
  const v = [
    { key: 'PETTY_VOUCHER_MAX', facilityId: null, value: '8000', effectiveFrom: '2026-01-01' },
    { key: 'PETTY_VOUCHER_MAX', facilityId: null, value: '9000', effectiveFrom: '2026-07-01' },
    { key: 'PETTY_VOUCHER_MAX', facilityId: 'F1', value: '5000', effectiveFrom: '2026-09-01' },
    { key: 'RELEASE_DUAL_ABOVE', facilityId: null, value: '250000', effectiveFrom: '2026-12-01' },
  ];
  it('takes the facility version, then the latest company version in force, then the default', () => {
    expect(resolveRule(v, 'PETTY_VOUCHER_MAX', 'F1', '2026-10-01')).toMatchObject({ value: '5000', source: 'FACILITY' });
    expect(resolveRule(v, 'PETTY_VOUCHER_MAX', 'F1', '2026-08-01')).toMatchObject({ value: '9000', source: 'COMPANY' });
    expect(resolveRule(v, 'PETTY_VOUCHER_MAX', 'F2', '2026-03-01')).toMatchObject({ value: '8000', source: 'COMPANY' });
    expect(resolveRule(v, 'PETTY_VOUCHER_MAX', null, '2025-12-31')).toMatchObject({ value: '10000', source: 'DEFAULT' });
    expect(resolveRule(v, 'RELEASE_DUAL_ABOVE', null, '2026-11-30').value).toBe('1000000');
  });
  it('checks values and scope', () => {
    expect(ruleValueProblem('RELEASE_DUAL_ABOVE', '500000', 'F1')).toMatch(/whole company/);
    expect(ruleValueProblem('PLAN_MAX_INSTALMENTS', '12.5', null)).toMatch(/whole number/);
    expect(ruleValueProblem('PLAN_MAX_INSTALMENTS', '40', null)).toMatch(/between/);
    expect(ruleValueProblem('PETTY_VOUCHER_MAX', '7500.50', 'F1')).toBeNull();
  });
});

describe('forecast accuracy', () => {
  it('is 100 less the difference as a share of actual cash, added up over the weeks', () => {
    expect(forecastAccuracy([{ forecast: d(950), actual: d(1000) }]).accuracy).toBe('95.00');
    // (50 + 300) / (1000 + 3000) = 8.75%
    expect(forecastAccuracy([{ forecast: d(950), actual: d(1000) }, { forecast: d(3300), actual: d(3000) }])).toMatchObject({ accuracy: '91.25', absError: '350.0000' });
    expect(forecastAccuracy([{ forecast: d(5000), actual: d(1000) }]).accuracy).toBe('0.00');
    expect(forecastAccuracy([]).accuracy).toBeNull();
  });
});

describe('runway and variances', () => {
  it('days of cash at the average committed outflow', () => {
    expect(runwayDays(d(1000), d(910), 91)).toBe(100);
    expect(runwayDays(d(1000), d(0), 91)).toBeNull();
    expect(runwayDays(d(-5), d(91), 91)).toBe(0);
  });
  it('shortage, overage or within tolerance', () => {
    expect(varianceKind(d(-60), d(50))).toBe('SHORT');
    expect(varianceKind(d(40), d(50))).toBe('OK');
    expect(varianceKind(d(0.01), d(0))).toBe('OVER');
  });
  it('validates the cashier session event', () => {
    const ok = { company_code: 'H', session_id: 'S1', cashier_ref: 'C1', business_date: '2026-11-30', opened_at: '2026-11-30T07:00:00+03:00', closed_at: '2026-11-30T15:00:00+03:00', currency: 'KES', totals: [{ tender: 'CASH', expected: '1000', counted: '990' }] };
    expect(CashierSessionClosedPayload.safeParse(ok).success).toBe(true);
    expect(CashierSessionClosedPayload.safeParse({ ...ok, totals: [...ok.totals, ...ok.totals] }).success).toBe(false);
  });
});

describe('payment priority', () => {
  it('statutory, salaries, doctors, suppliers; stops fitting at the first payment the cash cannot cover', () => {
    const out = prioritisePayments(
      [
        { category: 'AP_SUPPLIERS', ref: 'INV-2', payee: 'B', dueDate: '2026-12-01', amount: '100' },
        { category: 'AP_SUPPLIERS', ref: 'INV-1', payee: 'A', dueDate: '2026-11-20', amount: '500' },
        { category: 'STATUTORY', ref: 'PAYE', payee: 'KRA', dueDate: '2026-12-09', amount: '300' },
        { category: 'PAYROLL_NET', ref: 'NOV', payee: 'Staff', dueDate: '2026-11-28', amount: '400' },
      ],
      d(1000),
    );
    expect(out.map((p) => [p.ref, p.cumulative, p.fits])).toEqual([
      ['PAYE', '300.0000', true], ['NOV', '700.0000', true], ['INV-1', '1200.0000', false], ['INV-2', '1300.0000', false],
    ]);
  });
});
