import { d } from './money';
import { guaranteeRecovery, guaranteeTopUp, guaranteeUnits, lineTargets, normaliseTerms } from './doctors';

const line = (o: Partial<Record<'share' | 'adv' | 'billed' | 'collected' | 'wo' | 'alloc' | 'base', string>> & { closed?: boolean } = {}) =>
  lineTargets({
    sharePct: d(o.share ?? '0.7'),
    advancePct: d(o.adv ?? '0'),
    billed: d(o.billed ?? '1000'),
    collected: d(o.collected ?? '0'),
    writtenOff: d(o.wo ?? '0'),
    allocated: d(o.alloc ?? '0'),
    recoveryBase: d(o.base ?? '0'),
    closed: !!o.closed,
  });

describe('normaliseTerms', () => {
  it('maps each model to share / advance parameters', () => {
    expect(normaliseTerms({ model: 'RETENTION_ADVANCE', retentionPct: '0.3', advancePct: '0.5' }).terms?.sharePct.toFixed(2)).toBe('0.70');
    expect(normaliseTerms({ model: 'FULL_COLLECTED' }).terms?.sharePct.toFixed(0)).toBe('1');
    expect(normaliseTerms({ model: 'REVENUE_SHARE', sharePct: '0.6' }).terms?.advancePct.toFixed(0)).toBe('0');
    expect(normaliseTerms({ model: 'GUARANTEED_MINIMUM', sharePct: '0.6', guaranteeUnit: 'SESSION', guaranteeRate: '5000' }).terms?.guaranteeUnit).toBe('SESSION');
    expect(normaliseTerms({ model: 'HYBRID_ADVANCE', sharePct: '0.6', advancePct: '0.4' }).terms?.advancePct.toFixed(1)).toBe('0.4');
  });
  it('rejects inconsistent terms', () => {
    expect(normaliseTerms({ model: 'REVENUE_SHARE', sharePct: '0.6', advancePct: '0.2' }).errors).toHaveLength(1);
    expect(normaliseTerms({ model: 'RETENTION_ADVANCE', retentionPct: '0.3', sharePct: '0.8', advancePct: '0.5' }).errors[0]).toMatch(/1 - retentionPct/);
    expect(normaliseTerms({ model: 'GUARANTEED_MINIMUM', sharePct: '0.6' }).errors.length).toBe(2);
    expect(normaliseTerms({ model: 'HYBRID_ADVANCE', sharePct: '1.2', advancePct: '0.4' }).errors[0]).toMatch(/between 0 and 1/);
  });
});

describe('lineTargets', () => {
  it('accrues only the share of what was collected', () => {
    const t = line({ collected: '400' });
    expect([t.earned, t.accrued, t.uncollectedShare].map((x) => x.toFixed(2))).toEqual(['700.00', '280.00', '420.00']);
  });
  it('limits advances to advancePct of the collectible share less what the doctor already has', () => {
    expect(line({ adv: '0.5' }).advanceCapacity.toFixed(2)).toBe('350.00');
    expect(line({ adv: '0.5', collected: '200' }).advanceCapacity.toFixed(2)).toBe('210.00');
    expect(line({ adv: '0.5', alloc: '350' }).advanceCapacity.toFixed(2)).toBe('0.00');
    expect(line({ adv: '0.5', wo: '1000' }).advanceCapacity.toFixed(2)).toBe('0.00');
  });
  it('recovers the advance from the first collections after it', () => {
    const t = line({ adv: '0.5', alloc: '350', base: '0', collected: '300' });
    expect([t.recovered, t.exposure].map((x) => x.toFixed(2))).toEqual(['210.00', '140.00']);
    const full = line({ adv: '0.5', alloc: '350', collected: '1000', closed: true });
    expect(full.recovered.toFixed(2)).toBe('350.00');
  });
  it('recovers the whole advance from the fund when the line is written off (doctor bears collection risk)', () => {
    const t = line({ adv: '0.5', alloc: '350', collected: '100', wo: '900', closed: true });
    expect([t.accrued, t.recovered, t.exposure].map((x) => x.toFixed(2))).toEqual(['70.00', '350.00', '0.00']);
  });
  it('gives back recovery when a matched payment is reversed', () => {
    expect(line({ alloc: '350', collected: '0' }).recovered.toFixed(2)).toBe('0.00');
  });
});

describe('guarantee', () => {
  it('counts sessions as distinct dates and procedures as lines', () => {
    const ls = [{ invoiceDate: '2026-11-02' }, { invoiceDate: '2026-11-02' }, { invoiceDate: '2026-11-03' }];
    expect(guaranteeUnits('SESSION', ls)).toBe(2);
    expect(guaranteeUnits('PROCEDURE', ls)).toBe(3);
  });
  it('tops up only the shortfall and recovers it from later collections, releasing the rest at close', () => {
    expect(guaranteeTopUp(d(10000), d(3000), d(0)).toFixed(2)).toBe('7000.00');
    expect(guaranteeTopUp(d(10000), d(12000), d(0)).toFixed(2)).toBe('0.00');
    const g = { amount: d(4000), released: d(0), baseAccrued: d(3000) };
    expect(guaranteeRecovery({ ...g, periodAccrued: d(5000), allClosed: false }).recovered.toFixed(2)).toBe('2000.00');
    const closed = guaranteeRecovery({ ...g, periodAccrued: d(5000), allClosed: true });
    expect([closed.recovered, closed.released, closed.exposure].map((x) => x.toFixed(2))).toEqual(['2000.00', '2000.00', '0.00']);
  });
});
