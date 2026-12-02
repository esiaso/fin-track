import { BillingDailySummaryPayload, completenessPct, hoursBetween, StockOutMonthlyPayload, timeBar, unbilledAgeDays } from './feeds';
import { ClaimAdjudicatedPayload, PayrollBatchApprovedPayload } from './events';

describe('data feeds (Increment 26)', () => {
  it('validates the daily billing summary', () => {
    const ok = {
      company_code: 'H', business_date: '2026-12-01', currency: 'KES',
      departments: [{ department_code: 'LAB', rendered_count: 120, billed_count: 118, rendered_value: '60000', billed_value: '59000' }],
      unbilled: [{ item_ref: 'ORD-1', department_code: 'LAB', description: 'Full blood count', rendered_at: '2026-12-01T09:00:00+03:00', value: '500' }],
    };
    expect(BillingDailySummaryPayload.safeParse(ok).success).toBe(true);
    expect(BillingDailySummaryPayload.parse({ ...ok, unbilled: undefined }).unbilled).toEqual([]);
    expect(BillingDailySummaryPayload.safeParse({ ...ok, departments: [] }).success).toBe(false);
    expect(BillingDailySummaryPayload.safeParse({ ...ok, departments: [{ ...ok.departments[0], billed_value: '-1' }] }).success).toBe(false);
  });

  it('refuses more stock-outs than requests', () => {
    const ok = { company_code: 'H', period: '2026-11', requested_items: 400, stock_out_incidents: 3, items: [{ item_code: 'AMOX-500', item_name: 'Amoxicillin 500mg', incidents: 3 }] };
    expect(StockOutMonthlyPayload.safeParse(ok).success).toBe(true);
    expect(StockOutMonthlyPayload.safeParse({ ...ok, stock_out_incidents: 401 }).success).toBe(false);
    expect(StockOutMonthlyPayload.safeParse({ ...ok, period: '2026-13' }).success).toBe(false);
  });

  it('takes the new optional fields on existing events', () => {
    const adj = { company_code: 'H', claim_number: 'C1', adjudicated_date: '2026-12-01', lines: [{ line_id: 'L1', approved_amount: '0', rejected_amount: '100', rejection_category: 'PRICE_MISMATCH' }] };
    expect(ClaimAdjudicatedPayload.safeParse(adj).success).toBe(true);
    expect(ClaimAdjudicatedPayload.safeParse({ ...adj, lines: [{ ...adj.lines[0], rejection_category: 'WRONG' }] }).success).toBe(false);
    const shape = PayrollBatchApprovedPayload.shape;
    expect(shape.salary_date.safeParse('2026-11-28').success).toBe(true);
    expect(shape.correction_value.safeParse('-5').success).toBe(false);
  });

  it('ages unbilled services by East Africa calendar days', () => {
    expect(unbilledAgeDays('2026-12-01T22:30:00+03:00', '2026-12-01')).toBe(0);
    expect(unbilledAgeDays('2026-11-30T22:30:00Z', '2026-12-01')).toBe(0); // 01:30 on 1 December in Nairobi
    expect(unbilledAgeDays('2026-11-28T09:00:00+03:00', '2026-12-01')).toBe(3);
  });

  it('computes completeness, elapsed hours and the time bar', () => {
    expect(completenessPct(199, 200)).toBe('99.50');
    expect(completenessPct(0, 0)).toBeNull();
    expect(hoursBetween('2026-12-01T08:00:00+03:00', '2026-12-01T09:30:00+03:00')?.toFixed(2)).toBe('1.50');
    expect(hoursBetween('2026-12-01T10:00:00+03:00', '2026-12-01T09:00:00+03:00')).toBeNull();
    expect(hoursBetween(null, '2026-12-01T09:00:00+03:00')).toBeNull();
    expect(timeBar('2026-10-01', 60, 7, '2026-11-25')).toEqual({ deadline: '2026-11-30', daysLeft: 5, state: 'NEAR' });
    expect(timeBar('2026-10-01', 60, 7, '2026-12-01').state).toBe('PAST');
    expect(timeBar('2026-11-01', 60, 7, '2026-11-02').state).toBe('OK');
  });
});
