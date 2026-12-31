import { addMonthsIso, checkPrice, coverage, effectiveOnApproval, kenyaToday, marginOf, resolvePrice, reviewDates, reviewState } from './tariff';

describe('tariff prices', () => {
  const rows = [
    { payerId: null, schemeCode: null, effectiveFrom: '2026-01-01', unitPrice: '1000' },
    { payerId: null, schemeCode: null, effectiveFrom: '2027-01-01', unitPrice: '1100' },
    { payerId: 'SHA', schemeCode: null, effectiveFrom: '2026-07-01', unitPrice: '900' },
    { payerId: 'SHA', schemeCode: 'INPATIENT', effectiveFrom: '2026-07-01', unitPrice: '850' },
  ];
  it('picks the scheme, then the payer, then the cash price in force on the date', () => {
    expect(resolvePrice(rows, { payerId: 'SHA', schemeCode: 'INPATIENT', date: '2026-12-02' })).toMatchObject({ unitPrice: '850', basis: 'SCHEME' });
    expect(resolvePrice(rows, { payerId: 'SHA', schemeCode: 'OUTPATIENT', date: '2026-12-02' })).toMatchObject({ unitPrice: '900', basis: 'PAYER' });
    expect(resolvePrice(rows, { payerId: 'AAR', schemeCode: null, date: '2026-12-02' })).toMatchObject({ unitPrice: '1000', basis: 'CASH' });
    expect(resolvePrice(rows, { payerId: 'SHA', schemeCode: null, date: '2026-06-30' })).toMatchObject({ unitPrice: '1000', basis: 'CASH' });
  });
  it('falls back when a price has ended, and takes the first of two versions with the same date', () => {
    const ended = [...rows, { payerId: 'SHA', schemeCode: null, effectiveFrom: '2026-12-01', unitPrice: '0', ended: true }];
    expect(resolvePrice(ended, { payerId: 'SHA', schemeCode: null, date: '2026-12-02' })).toMatchObject({ unitPrice: '1000', basis: 'CASH' });
    expect(resolvePrice(ended, { payerId: 'SHA', schemeCode: null, date: '2026-11-30' })).toMatchObject({ unitPrice: '900', basis: 'PAYER' });
    expect(resolvePrice([{ payerId: null, schemeCode: null, effectiveFrom: '2026-01-01', unitPrice: '1200' }, ...rows], { payerId: null, schemeCode: null, date: '2026-02-01' })!.unitPrice).toBe('1200');
  });
  it('takes a new price only from its effective date', () => {
    expect(resolvePrice(rows, { payerId: null, schemeCode: null, date: '2026-12-31' })!.unitPrice).toBe('1000');
    expect(resolvePrice(rows, { payerId: null, schemeCode: null, date: '2027-01-01' })!.unitPrice).toBe('1100');
    expect(resolvePrice(rows, { payerId: null, schemeCode: null, date: '2025-12-31' })).toBeNull();
  });
  it('starts a late approval on the approval date', () => {
    expect(effectiveOnApproval('2027-01-01', '2026-12-02')).toBe('2027-01-01');
    expect(effectiveOnApproval('2026-12-01', '2026-12-02')).toBe('2026-12-02');
  });
});

describe('margin', () => {
  it('adds items, staff minutes at an hourly rate and other costs', () => {
    // 2 × 150 + 45 min at 1,200/h (900) + 1 × 300 = 1,500 direct cost on a 2,500 fee.
    expect(marginOf('2500', [{ kind: 'ITEM', quantity: '2', unitCost: '150' }, { kind: 'STAFF', quantity: '45', unitCost: '1200' }, { kind: 'OTHER', quantity: '1', unitCost: '300' }]))
      .toEqual({ directCost: '1500.00', margin: '1000.00', marginPct: '40.00' });
    expect(marginOf('0', []).marginPct).toBeNull();
  });
});

describe('reviews', () => {
  it('schedules reviews by frequency, keeping month ends', () => {
    expect(reviewDates('HALF_YEARLY', '2026-06-30', '2027-12-31')).toEqual(['2026-06-30', '2026-12-30', '2027-06-30', '2027-12-30']);
    expect(addMonthsIso('2026-08-31', 6)).toBe('2027-02-28');
    expect(reviewDates('ANNUAL', '2026-03-31', '2026-12-31')).toEqual(['2026-03-31']);
  });
  it('shows reviews as due 30 days ahead and overdue after the date', () => {
    expect(reviewState({ dueDate: '2026-12-31', completedOn: null }, '2026-11-30')).toBe('UPCOMING');
    expect(reviewState({ dueDate: '2026-12-31', completedOn: null }, '2026-12-02')).toBe('DUE');
    expect(reviewState({ dueDate: '2026-11-30', completedOn: null }, '2026-12-02')).toBe('OVERDUE');
    expect(reviewState({ dueDate: '2026-11-30', completedOn: '2026-12-01' }, '2026-12-02')).toBe('DONE_LATE');
  });
});

describe('billed price check', () => {
  it('flags differences beyond the tolerance', () => {
    expect(checkPrice({ unitPrice: '1000', quantity: '1', amount: '1000' }, '1000')).toEqual({ result: 'MATCH', difference: '0.00' });
    expect(checkPrice({ unitPrice: '1050', quantity: '2', amount: '2100' }, '1000')).toEqual({ result: 'ABOVE_TARIFF', difference: '50.00' });
    expect(checkPrice({ unitPrice: '990', quantity: '1', amount: '990' }, '1000', '10').result).toBe('MATCH');
    expect(checkPrice({ unitPrice: '980', quantity: '1', amount: '980' }, '1000', '10').result).toBe('BELOW_TARIFF');
    expect(checkPrice({ unitPrice: '980', quantity: '1', amount: '980' }, null).result).toBe('NO_TARIFF');
    expect(checkPrice({ unitPrice: null, quantity: null, amount: '980' }, '1000').result).toBe('NOT_CHECKABLE');
  });
  it('starts the day at midnight in Kenya, not in UTC', () => {
    expect(kenyaToday(Date.parse('2026-12-31T20:59:59Z'))).toBe('2026-12-31');
    expect(kenyaToday(Date.parse('2026-12-31T21:00:00Z'))).toBe('2027-01-01');
  });
  it('measures tariff coverage over active services (KPI 6.1)', () => {
    expect(coverage([{ active: true, priced: true }, { active: true, priced: false }, { active: false, priced: false }, { active: true, priced: true }])).toEqual({ total: 3, priced: 2, pct: '66.67' });
  });
});
