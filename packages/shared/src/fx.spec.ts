import { parseRatesCsv, realisedDifference, revaluationDifference, toBase } from './fx';

describe('fx', () => {
  it('converts to base at 4 dp', () => {
    expect(toBase('100.00', '129.2512').toFixed(4)).toBe('12925.1200');
    expect(toBase('0.01', '129.25125').toFixed(4)).toBe('1.2925');
  });

  it('revalues a balance at the closing rate in cents', () => {
    const r = revaluationDifference('1000', '129000', '130.155');
    expect(r.revalued.toFixed(2)).toBe('130155.00');
    expect(r.difference.toFixed(2)).toBe('1155.00');
    // a credit (liability) balance loses value when the rate rises
    expect(revaluationDifference('-1000', '-129000', '130').difference.toFixed(2)).toBe('-1000.00');
    // a fully settled account with a leftover base residue is cleared to zero
    expect(revaluationDifference('0', '12.5', '130').difference.toFixed(2)).toBe('-12.50');
  });

  it('measures the realised difference between booked and settled rates', () => {
    expect(realisedDifference('500', '128', '130').toFixed(4)).toBe('1000.0000');
    expect(realisedDifference('500', '130', '128').toFixed(4)).toBe('-1000.0000');
  });

  it('parses a CBK-style rates file', () => {
    const { rows, errors } = parseRatesCsv('Date,Currency,Mean,Buy,Sell\n02/11/2026,US DOLLAR,"129.2500",129.15,129.35\n02/11/2026,EURO,150.10,150,150.2\n');
    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { line: 2, rateDate: '2026-11-02', currency: 'USD', rate: '129.25' },
      { line: 3, rateDate: '2026-11-02', currency: 'EUR', rate: '150.1' },
    ]);
  });

  it('parses a plain date,currency,rate file and reports bad rows', () => {
    const { rows, errors } = parseRatesCsv('date,currency,rate\n2026-11-30,usd,130.1\n2026-02-30,USD,1\n2026-11-30,XX,1\n2026-11-30,GBP,-2\n');
    expect(rows).toEqual([{ line: 2, rateDate: '2026-11-30', currency: 'USD', rate: '130.1' }]);
    expect(errors).toHaveLength(3);
  });

  it('refuses a file without the needed columns', () => {
    expect(parseRatesCsv('when,what\n1,2').errors[0]).toMatch(/Header/);
  });
});
