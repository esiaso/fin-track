import { allocateReceipts, AllocRule, AllocSlice, poLineCommitment, positionFigures, prorate, validateRules } from './budgets';
import { d } from './money';

const slice = (key: string, amount: string, payerId: string | null = null, serviceLine = 'OPD', facilityId = 'F1'): AllocSlice => ({ key, facilityId, payerId, serviceLine, amount: d(amount) });
const sumBy = (lines: { voteHeadId: string; amount: ReturnType<typeof d> }[], vh: string) => lines.filter((l) => l.voteHeadId === vh).reduce((a, l) => a.plus(l.amount), d(0)).toFixed(4);

describe('prorate', () => {
  it('splits exactly with no drift', () => {
    const m = prorate(d('100'), [
      { key: 'a', weight: d(1) },
      { key: 'b', weight: d(1) },
      { key: 'c', weight: d(1) },
    ]);
    expect([...m.values()].reduce((a, v) => a.plus(v), d(0)).toFixed(4)).toBe('100.0000');
    expect(m.get('a')!.toFixed(4)).toBe('33.3334');
  });
  it('keeps the sign of negative totals (claw-back)', () => {
    const m = prorate(d('-10'), [
      { key: 'a', weight: d(3) },
      { key: 'b', weight: d(1) },
    ]);
    expect(m.get('a')!.toFixed(2)).toBe('-7.50');
    expect(m.get('b')!.toFixed(2)).toBe('-2.50');
  });
});

describe('allocateReceipts', () => {
  const slices = [slice('sha-opd', '60000', 'SHA', 'OPD'), slice('sha-lab', '20000', 'SHA', 'LAB'), slice('cash-opd', '20000', null, 'OPD')];

  it('applies restricted, then fixed/priority, then percentage; the rest is unallocated', () => {
    const rules: AllocRule[] = [
      { id: 'r-sha', voteHeadId: 'VH-SHA', method: 'PERCENTAGE', priority: 1, pct: d('0.1'), payerId: 'SHA' }, // 8,000
      { id: 'r-lab', voteHeadId: 'VH-LAB', method: 'FIXED', priority: 2, cap: d('5000'), serviceLine: 'LAB' }, // 5,000 from LAB only
      { id: 'r-fix', voteHeadId: 'VH-UTIL', method: 'FIXED', priority: 10, cap: d('7000') }, // 7,000
      { id: 'r-pri', voteHeadId: 'VH-DRUGS', method: 'PRIORITY', priority: 20, need: d('30000') }, // 30,000 unfunded
      { id: 'r-pct1', voteHeadId: 'VH-OPS', method: 'PERCENTAGE', priority: 30, pct: d('0.5') }, // half of what is left
      { id: 'r-pct2', voteHeadId: 'VH-CAPEX', method: 'PERCENTAGE', priority: 31, pct: d('0.25') },
    ];
    const r = allocateReceipts(slices, rules);
    expect(sumBy(r.lines, 'VH-SHA')).toBe('8000.0000');
    expect(sumBy(r.lines, 'VH-LAB')).toBe('5000.0000');
    // LAB fixed came only from the SHA/LAB slice
    expect(r.lines.filter((l) => l.ruleId === 'r-lab').map((l) => l.sliceKey)).toEqual(['sha-lab']);
    expect(sumBy(r.lines, 'VH-UTIL')).toBe('7000.0000');
    expect(sumBy(r.lines, 'VH-DRUGS')).toBe('30000.0000');
    // left after step 2: 100,000 - 8,000 - 5,000 - 7,000 - 30,000 = 50,000
    expect(sumBy(r.lines, 'VH-OPS')).toBe('25000.0000');
    expect(sumBy(r.lines, 'VH-CAPEX')).toBe('12500.0000');
    expect(r.unallocatedTotal.toFixed(4)).toBe('12500.0000');
    expect(r.allocated.plus(r.unallocatedTotal).toFixed(4)).toBe(r.total.toFixed(4));
    for (const [, v] of r.unallocated) expect(v.gte(0)).toBe(true);
  });

  it('never allocates more than the receipts (fixed and priority are bounded by what is available)', () => {
    const r = allocateReceipts([slice('x', '1000')], [
      { id: 'a', voteHeadId: 'A', method: 'FIXED', priority: 1, cap: d('800') },
      { id: 'b', voteHeadId: 'B', method: 'FIXED', priority: 2, cap: d('800') },
      { id: 'c', voteHeadId: 'C', method: 'PRIORITY', priority: 3 },
    ]);
    expect(sumBy(r.lines, 'A')).toBe('800.0000');
    expect(sumBy(r.lines, 'B')).toBe('200.0000');
    expect(sumBy(r.lines, 'C')).toBe('0.0000');
    expect(r.unallocatedTotal.toFixed(4)).toBe('0.0000');
  });

  it('a payer-restricted rule never touches other payers', () => {
    const r = allocateReceipts([slice('cash', '5000', null)], [{ id: 'a', voteHeadId: 'A', method: 'PERCENTAGE', priority: 1, pct: d('1'), payerId: 'SHA' }]);
    expect(r.lines).toHaveLength(0);
    expect(r.unallocatedTotal.toFixed(2)).toBe('5000.00');
  });

  it('rejects unrestricted percentages over 100%', () => {
    const rules: AllocRule[] = [
      { id: 'a', voteHeadId: 'A', method: 'PERCENTAGE', priority: 1, pct: d('0.6') },
      { id: 'b', voteHeadId: 'B', method: 'PERCENTAGE', priority: 2, pct: d('0.5') },
    ];
    expect(validateRules(rules).length).toBe(1);
    expect(() => allocateReceipts(slices, rules)).toThrow(/100%/);
    // a facility-scoped rule only adds up with rules that can apply to that facility
    expect(validateRules([rules[0], { ...rules[1], facilityId: 'F2' }])).toHaveLength(1);
    expect(validateRules([{ ...rules[0], facilityId: 'F1' }, { ...rules[1], facilityId: 'F2' }])).toHaveLength(0);
  });
});

describe('poLineCommitment', () => {
  const base = { ordered: d('10000'), goodsReceived: d(0), invoiced: d(0), manualRelease: d(0), closed: false };
  it('relieves goods at GRN and tracks received-not-invoiced until the invoice posts', () => {
    const g = poLineCommitment({ ...base, goodsReceived: d('6000') });
    expect([g.open, g.relieved, g.receivedNotInvoiced].map((x) => x.toFixed(0))).toEqual(['4000', '6000', '6000']);
    const i = poLineCommitment({ ...base, goodsReceived: d('6000'), invoiced: d('6000') });
    expect([i.open, i.receivedNotInvoiced].map((x) => x.toFixed(0))).toEqual(['4000', '0']);
  });
  it('relieves services at invoice and releases the rest when the PO closes', () => {
    const s = poLineCommitment({ ...base, invoiced: d('2500') });
    expect(s.open.toFixed(0)).toBe('7500');
    const c = poLineCommitment({ ...base, invoiced: d('2500'), closed: true });
    expect([c.open, c.released].map((x) => x.toFixed(0))).toEqual(['0', '7500']);
  });
  it('never relieves more than was committed (price variance goes to actual)', () => {
    const v = poLineCommitment({ ...base, invoiced: d('11000') });
    expect([v.open, v.relieved].map((x) => x.toFixed(0))).toEqual(['0', '10000']);
  });
});

describe('positionFigures', () => {
  it('available = current appropriation - pre-commitments - commitments - received-not-invoiced - actual', () => {
    const f = positionFigures({ original: d('100'), revisions: d('20'), preCommitted: d('5'), committed: d('30'), receivedNotInvoiced: d('10'), actual: d('40') });
    expect(f.current.toFixed(0)).toBe('120');
    expect(f.available.toFixed(0)).toBe('35');
  });
});
