import { addBusinessDays, businessDaysAfter, FOP_AREAS, FOP_CATALOGUE, fopPeriodFromKey, fopPeriodOf, fopPeriodsBack, fopRag } from './fop';
import { ROLE_PERMISSIONS } from './permissions';

describe('finance operations KPI catalogue', () => {
  it('holds the framework\'s 24 KPIs, three per area, with unique codes and references', () => {
    expect(FOP_CATALOGUE).toHaveLength(24);
    expect(new Set(FOP_CATALOGUE.map((k) => k.code)).size).toBe(24);
    expect(new Set(FOP_CATALOGUE.map((k) => k.ref)).size).toBe(24);
    for (const a of FOP_AREAS) expect(FOP_CATALOGUE.filter((k) => k.area === a.area)).toHaveLength(3);
  });
  it('gives every owner role read access to the register', () => {
    for (const k of FOP_CATALOGUE) expect(ROLE_PERMISSIONS[k.ownerRole]).toContain('fop:read');
  });
  it('marks 17 KPIs as computed today and names the increment that brings the rest', () => {
    expect(FOP_CATALOGUE.filter((k) => k.source.status === 'COMPUTED')).toHaveLength(17);
    for (const k of FOP_CATALOGUE.filter((x) => x.source.status === 'AWAITING')) expect(k.source.increment).toBeGreaterThanOrEqual(23);
  });
});

describe('periods', () => {
  it('finds the calendar period of each frequency', () => {
    expect(fopPeriodOf('WEEKLY', '2026-12-02')).toEqual({ frequency: 'WEEKLY', key: '2026-W49', start: '2026-11-30', end: '2026-12-06' });
    expect(fopPeriodOf('WEEKLY', '2027-01-01').key).toBe('2026-W53');
    expect(fopPeriodOf('MONTHLY', '2024-02-10')).toEqual({ frequency: 'MONTHLY', key: '2024-02', start: '2024-02-01', end: '2024-02-29' });
    expect(fopPeriodOf('QUARTERLY', '2026-11-15')).toEqual({ frequency: 'QUARTERLY', key: '2026-Q4', start: '2026-10-01', end: '2026-12-31' });
    expect(fopPeriodOf('HALF_YEARLY', '2026-03-15')).toEqual({ frequency: 'HALF_YEARLY', key: '2026-H1', start: '2026-01-01', end: '2026-06-30' });
  });
  it('parses keys back and refuses keys that do not fit', () => {
    for (const [f, k] of [['DAILY', '2026-11-30'], ['WEEKLY', '2026-W01'], ['WEEKLY', '2026-W53'], ['MONTHLY', '2026-11'], ['QUARTERLY', '2026-Q1'], ['HALF_YEARLY', '2026-H2']] as const) expect(fopPeriodFromKey(f, k).key).toBe(k);
    expect(fopPeriodFromKey('WEEKLY', '2026-W01').start).toBe('2025-12-29');
    expect(() => fopPeriodFromKey('MONTHLY', '2026-13')).toThrow();
    expect(() => fopPeriodFromKey('WEEKLY', '2025-W53')).toThrow();
    expect(() => fopPeriodFromKey('QUARTERLY', '2026-11')).toThrow();
  });
  it('steps back through periods', () => {
    expect(fopPeriodsBack(fopPeriodOf('MONTHLY', '2026-02-10'), 3).map((p) => p.key)).toEqual(['2025-12', '2026-01', '2026-02']);
  });
  it('counts business days after a date', () => {
    expect(businessDaysAfter('2026-11-30', '2026-12-04')).toBe(4); // Mon 30 Nov -> Fri 4 Dec
    expect(businessDaysAfter('2026-10-31', '2026-11-03')).toBe(2); // Sat -> Mon, Tue
    expect(businessDaysAfter('2026-11-30', '2026-11-30')).toBe(0);
    expect(addBusinessDays('2026-12-04', 2)).toBe('2026-12-08'); // Fri + 2 = Tue
  });
});

describe('red / amber / green', () => {
  it('colours against the target and the amber band in the KPI\'s direction', () => {
    expect(fopRag('99.6', '99.5', '0.5', 'HIGHER')).toBe('GREEN');
    expect(fopRag('99.0', '99.5', '0.5', 'HIGHER')).toBe('AMBER');
    expect(fopRag('98.9', '99.5', '0.5', 'HIGHER')).toBe('RED');
    expect(fopRag('1.0', '1.0', '0.5', 'LOWER')).toBe('GREEN');
    expect(fopRag('1.5', '1.0', '0.5', 'LOWER')).toBe('AMBER');
    expect(fopRag('1.6', '1.0', '0.5', 'LOWER')).toBe('RED');
    expect(fopRag('1.6', null, null, 'LOWER')).toBe('NO_TARGET');
    expect(fopRag(null, '1.0', '0.5', 'LOWER')).toBe('NO_DATA');
  });
});
