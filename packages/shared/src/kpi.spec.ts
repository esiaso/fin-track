import { claimComplexity, KPI_CATALOGUE, KPI_ROLES, kpisForRole, pct, ratingFor, scoreKpi, weightedTotal, workingDays } from './kpi';
import { buildForecast, expectedReceiptDate } from './forecast';

describe('KPI catalogue', () => {
  it('has unique codes and default weights of 100 per role', () => {
    expect(new Set(KPI_CATALOGUE.map((k) => k.code)).size).toBe(KPI_CATALOGUE.length);
    for (const r of KPI_ROLES) expect(kpisForRole(r).reduce((s, k) => s + k.defaultWeight, 0)).toBe(100);
  });
});

describe('scoreKpi', () => {
  it('scores higher-is-better against the target and caps it', () => {
    expect(scoreKpi('85', '85', 'HIGHER')).toBe('100.00');
    expect(scoreKpi('42.5', '85', 'HIGHER')).toBe('50.00');
    expect(scoreKpi('200', '85', 'HIGHER')).toBe('120.00');
    expect(scoreKpi('200', '85', 'HIGHER', 100)).toBe('100.00');
  });
  it('scores lower-is-better inversely; zero actual earns the cap', () => {
    expect(scoreKpi('60', '60', 'LOWER')).toBe('100.00');
    expect(scoreKpi('120', '60', 'LOWER')).toBe('50.00');
    expect(scoreKpi('0', '5', 'LOWER')).toBe('120.00');
  });
  it('never goes negative and leaves unmeasurable KPIs unscored', () => {
    expect(scoreKpi('-10', '10', 'HIGHER')).toBe('0.00');
    expect(scoreKpi(null, '10', 'HIGHER')).toBeNull();
  });
});

describe('weightedTotal and rating', () => {
  it('re-bases weights when a KPI has no score', () => {
    expect(weightedTotal([{ score: '100.00', weight: 50 }, { score: '50.00', weight: 25 }, { score: null, weight: 25 }])).toBe('83.33');
    expect(weightedTotal([{ score: null, weight: 100 }])).toBeNull();
    expect(ratingFor('100.00')).toBe('EXCEEDS');
    expect(ratingFor('85')).toBe('MEETS');
    expect(ratingFor('70')).toBe('PARTLY_MEETS');
    expect(ratingFor('69.99')).toBe('BELOW');
  });
});

describe('helpers', () => {
  it('counts working days and claim complexity', () => {
    expect(workingDays('2026-11-01', '2026-11-30')).toBe(21);
    expect(claimComplexity(1)).toBe(1);
    expect(claimComplexity(5)).toBe(2);
    expect(claimComplexity(40)).toBe(3);
    expect(pct(1, 3)).toBe('33.33');
    expect(pct(1, 0)).toBeNull();
  });
});

describe('buildForecast', () => {
  it('buckets flows by week, puts late items in week 1 and keeps the rest beyond the horizon', () => {
    const f = buildForecast('2026-12-01', 2, '1000', [
      { date: '2026-11-20', amount: '100', direction: 'IN', category: 'AR_PAYER' },
      { date: '2026-12-03', amount: '300', direction: 'OUT', category: 'AP_SUPPLIERS' },
      { date: '2026-12-08', amount: '50', direction: 'IN', category: 'AR_PAYER' },
      { date: '2026-12-09', amount: '2000', direction: 'OUT', category: 'PAYROLL_NET' },
      { date: '2027-02-01', amount: '75', direction: 'IN', category: 'AR_PATIENT' },
    ]);
    expect(f.weeks[0]).toMatchObject({ from: '2026-12-01', to: '2026-12-07', totalIn: '100.0000', totalOut: '300.0000', closing: '800.0000' });
    expect(f.weeks[1]).toMatchObject({ opening: '800.0000', closing: '-1150.0000' });
    expect(f.lowest).toEqual({ week: 2, closing: '-1150.0000' });
    expect(f.beyondHorizon.totalIn).toBe('75.0000');
  });
  it('shifts expected receipts by the payer delay but never before today', () => {
    expect(expectedReceiptDate('2026-11-01', '2026-12-01', 10)).toBe('2026-12-01');
    expect(expectedReceiptDate('2026-12-10', '2026-12-01', 10)).toBe('2026-12-20');
  });
});

import { localDate, nextRunAt, zonedInstant } from './reports';

describe('report schedules', () => {
  it('fires daily at local time in Nairobi (UTC+3)', () => {
    const after = new Date('2026-11-29T05:00:00Z'); // 08:00 local
    expect(nextRunAt({ frequency: 'DAILY', timeOfDay: '07:00', timezone: 'Africa/Nairobi' }, after).toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(nextRunAt({ frequency: 'DAILY', timeOfDay: '09:30', timezone: 'Africa/Nairobi' }, after).toISOString()).toBe('2026-11-29T06:30:00.000Z');
  });
  it('fires weekly on the given weekday and monthly on the given day', () => {
    const after = new Date('2026-11-29T05:00:00Z'); // Sunday
    expect(nextRunAt({ frequency: 'WEEKLY', timeOfDay: '07:00', timezone: 'Africa/Nairobi', dayOfWeek: 1 }, after).toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(nextRunAt({ frequency: 'MONTHLY', timeOfDay: '06:00', timezone: 'Africa/Nairobi', dayOfMonth: 1 }, after).toISOString()).toBe('2026-12-01T03:00:00.000Z');
  });
  it('handles a zone with daylight saving', () => {
    expect(zonedInstant('2026-07-01', '07:00', 'Europe/London').toISOString()).toBe('2026-07-01T06:00:00.000Z');
    expect(zonedInstant('2026-12-01', '07:00', 'Europe/London').toISOString()).toBe('2026-12-01T07:00:00.000Z');
    expect(localDate(new Date('2026-11-29T22:30:00Z'), 'Africa/Nairobi')).toBe('2026-11-30');
  });
});
