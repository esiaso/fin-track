import { depreciationSchedule, endOfMonth } from './assets';

const base = { cost: '120000', residualValue: '0', method: 'STRAIGHT_LINE' as const, usefulLifeMonths: 12, inServiceDate: '2026-01-01', accumulated: '0' };

describe('depreciation', () => {
  it('straight line, full first month', () => {
    const s = depreciationSchedule(base, '2026-12-31');
    expect(s).toHaveLength(12);
    expect(s.every((m) => m.amount === '10000.00')).toBe(true);
    expect(s[11].accumulatedAfter).toBe('120000.00');
    expect(depreciationSchedule(base, '2027-06-30')).toHaveLength(12);
  });

  it('pro-rates the first month by days and finishes the life in the thirteenth month', () => {
    const s = depreciationSchedule({ ...base, inServiceDate: '2026-11-16' }, '2027-12-31');
    expect(s[0]).toMatchObject({ month: '2026-11', from: '2026-11-16', to: '2026-11-30', amount: '5000.00' });
    expect(s[1].amount).toBe('10000.00');
    expect(s).toHaveLength(13);
    expect(s[12]).toMatchObject({ month: '2027-11', amount: '5000.00', accumulatedAfter: '120000.00' });
  });

  it('stops at the residual value and rounds to the cent', () => {
    const s = depreciationSchedule({ ...base, cost: '1000', residualValue: '100', usefulLifeMonths: 7 }, '2027-12-31');
    expect(s.map((m) => m.amount)).toEqual(['128.57', '128.57', '128.57', '128.57', '128.57', '128.58', '128.57']);
    expect(s[6].accumulatedAfter).toBe('900.00');
  });

  it('continues after what is already depreciated and catches up missed months', () => {
    const s = depreciationSchedule({ ...base, accumulated: '20000', depreciatedTo: '2026-02-28' }, '2026-05-31');
    expect(s.map((m) => m.month)).toEqual(['2026-03', '2026-04', '2026-05']);
    expect(s.map((m) => m.amount)).toEqual(['10000.00', '10000.00', '10000.00']);
    expect(depreciationSchedule({ ...base, accumulated: '20000', depreciatedTo: '2026-05-31' }, '2026-05-31')).toEqual([]);
  });

  it('spreads an opening balance over the remaining life', () => {
    // 60-month asset in service Jan 2024, brought in at 1 Jan 2026 with 40,000 depreciated (36 months left)
    const s = depreciationSchedule({ ...base, usefulLifeMonths: 60, inServiceDate: '2024-01-01', accumulated: '40000', depreciatedTo: '2025-12-31' }, '2026-01-31');
    expect(s[0].amount).toBe('2222.22');
  });

  it('reducing balance charges rate / 12 on the carrying amount', () => {
    const s = depreciationSchedule({ ...base, method: 'REDUCING_BALANCE', annualRate: '0.24', usefulLifeMonths: 120 }, '2026-02-28');
    expect(s.map((m) => m.amount)).toEqual(['2400.00', '2352.00']);
  });

  it('charges nothing before the asset is in service', () => {
    expect(depreciationSchedule({ ...base, inServiceDate: '2026-12-01' }, '2026-11-30')).toEqual([]);
  });

  it('month ends', () => {
    expect(endOfMonth('2028-02-10')).toBe('2028-02-29');
    expect(endOfMonth('2026-12-01')).toBe('2026-12-31');
  });
});
