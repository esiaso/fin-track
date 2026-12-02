import { d } from './money';
import {
  bankReconItems, buildCashFlow, CashFlowAccount, defaultCashFlowClass, documentContentType, dueState, licenceState, obligationOccurrences, onTimeRate, reconDue, reconUnexplained, retainUntil, safeFileName,
} from './governance';

describe('reconciliation register', () => {
  it('is due monthly, at quarter ends or at the year end', () => {
    expect(reconDue('MONTHLY', '2026-11-30')).toBe(true);
    expect(reconDue('QUARTERLY', '2026-11-30')).toBe(false);
    expect(reconDue('QUARTERLY', '2026-12-31')).toBe(true);
    expect(reconDue('ANNUAL', '2026-09-30')).toBe(false);
    expect(reconDue('ANNUAL', '2026-12-31')).toBe(true);
  });
  it('explains the difference item by item', () => {
    expect(reconUnexplained('1000', '900', ['150', '-50']).toFixed(2)).toBe('0.00');
    expect(reconUnexplained('1000', '900', ['60']).toFixed(2)).toBe('40.00');
  });
  it('turns a bank reconciliation into signed items that explain book less statement', () => {
    // book 10,000; statement 9,700 + deposits in transit 800 − unpresented 400 = 10,100 adjusted bank;
    // adjusted book 10,000 + credits 150 − charges 50 = 10,100.
    const items = bankReconItems({ depositsInTransit: '800', unpresentedPayments: '400', unrecordedCredits: '150', unrecordedDebits: '50' });
    expect(items.map((i) => i.amount.toFixed(0))).toEqual(['800', '-400', '-150', '50']);
    expect(reconUnexplained('10000', '9700', items.map((i) => i.amount)).isZero()).toBe(true);
  });
});

describe('supporting documents', () => {
  it('accepts known file types only and cleans names', () => {
    expect(documentContentType('Invoice 12.PDF')).toBe('application/pdf');
    expect(documentContentType('run.exe')).toBeNull();
    expect(documentContentType('noext')).toBeNull();
    expect(safeFileName('../../etc/pass wd?.pdf')).toBe('pass wd_.pdf');
  });
  it('keeps files for whole years from upload', () => {
    expect(retainUntil('2026-12-02', 7)).toBe('2033-12-02');
    expect(retainUntil('2028-02-29', 5)).toBe('2033-02-28');
  });
});

describe('compliance calendar', () => {
  it('puts monthly returns in the month after the period', () => {
    const o = obligationOccurrences({ frequency: 'MONTHLY', dueDay: 9, dueMonthsAfter: 1 }, '2026-12-01', '2027-01-31');
    expect(o.map((x) => [x.periodLabel, x.dueDate])).toEqual([['2026-11', '2026-12-09'], ['2026-12', '2027-01-09']]);
  });
  it('clamps the due day to the month end and handles quarters and years', () => {
    expect(obligationOccurrences({ frequency: 'QUARTERLY', dueDay: 31, dueMonthsAfter: 1 }, '2027-01-01', '2027-06-30').map((x) => [x.periodLabel, x.periodStart, x.dueDate])).toEqual([['2026 Q4', '2026-10-01', '2027-01-31'], ['2027 Q1', '2027-01-01', '2027-04-30']]);
    expect(obligationOccurrences({ frequency: 'ANNUAL', dueDay: 30, dueMonthsAfter: 6 }, '2027-01-01', '2027-12-31').map((x) => [x.periodLabel, x.dueDate])).toEqual([['2026', '2027-06-30']]);
  });
  it('splits instalment tax into four 25% payments on the 20th of April, June, September and December', () => {
    const o = obligationOccurrences({ frequency: 'INSTALMENT_TAX', dueDay: 20, dueMonthsAfter: 0, annualAmount: '4800000' }, '2027-01-01', '2027-12-31');
    expect(o.map((x) => [x.dueDate, x.instalment, x.amount])).toEqual([['2027-04-20', 1, '1200000.00'], ['2027-06-20', 2, '1200000.00'], ['2027-09-20', 3, '1200000.00'], ['2027-12-20', 4, '1200000.00']]);
  });
  it('counts what was submitted by the due date (KPI 5.3)', () => {
    const today = '2026-12-15';
    const items = [
      { dueDate: '2026-12-09', submittedOn: '2026-12-08' },
      { dueDate: '2026-12-09', submittedOn: '2026-12-11' },
      { dueDate: '2026-12-10', submittedOn: null },
      { dueDate: '2026-12-20', submittedOn: null },
      { dueDate: '2026-12-20', submittedOn: '2026-12-14' },
      { dueDate: '2026-12-05', submittedOn: null, notApplicable: true },
    ];
    expect(onTimeRate(items, today)).toEqual({ due: 4, onTime: 2, pct: '50.00' });
    expect(dueState(items[1], today)).toBe('SUBMITTED_LATE');
    expect(dueState(items[2], today)).toBe('OVERDUE');
    expect(dueState(items[3], today)).toBe('DUE_SOON');
    expect(dueState({ dueDate: '2027-01-20', submittedOn: null }, today)).toBe('UPCOMING');
    expect(onTimeRate([], today).pct).toBeNull();
  });
  it('reminds ahead of a licence expiry', () => {
    expect(licenceState('2027-01-31', 60, '2026-12-01')).toEqual({ state: 'VALID', remindOn: '2026-12-02', daysLeft: 61 });
    expect(licenceState('2027-01-31', 60, '2026-12-02').state).toBe('RENEWAL_DUE');
    expect(licenceState('2026-11-30', 60, '2026-12-02')).toMatchObject({ state: 'EXPIRED', daysLeft: -2 });
  });
});

describe('cash flow statement', () => {
  const acc = (code: string, type: CashFlowAccount['type'], cls: CashFlowAccount['cls'], movement: string, opening = '0', fxMovement = '0'): CashFlowAccount => ({ accountId: code, code, name: code, type, cls, movement, opening, fxMovement });
  it('ties operating, investing and financing flows to the movement in cash', () => {
    // Period: revenue 1,000 billed (receivable +300, cash +700); expenses 400 of which depreciation 100, 250 paid,
    // 50 accrued; equipment bought 200 for cash; a loan of 500 received; 30 revaluation gain on a USD bank account.
    const accounts = [
      acc('4000', 'REVENUE', 'OPERATING', '-1000'),
      acc('6000', 'EXPENSE', 'OPERATING', '300'),
      acc('6100', 'EXPENSE', 'OPERATING', '100'),
      acc('7900', 'REVENUE', 'OPERATING', '-30'),
      acc('1100', 'ASSET', 'OPERATING', '300'),
      acc('2100', 'LIABILITY', 'OPERATING', '-50'),
      acc('1600', 'ASSET', 'INVESTING', '200'),
      acc('1690', 'ASSET', 'NON_CASH', '-100'),
      acc('2500', 'LIABILITY', 'FINANCING', '-500'),
      acc('1000', 'ASSET', 'CASH', '780', '2000', '30'),
    ];
    // Every movement balances: −1000 + 300 + 100 − 30 + 300 − 50 + 200 − 100 − 500 + 780 = 0.
    const cf = buildCashFlow(accounts);
    expect(cf.surplus).toBe('630.0000');
    expect(cf.operating.adjustments.map((l) => [l.name, l.amount])).toEqual([['1690', '100.0000'], ['Exchange differences on cash balances', '-30.0000']]);
    expect(cf.operating.workingCapital.map((l) => [l.code, l.amount])).toEqual([['1100', '-300.0000'], ['2100', '50.0000']]);
    expect(cf.operating.total).toBe('450.0000');
    expect(cf.investing.total).toBe('-200.0000');
    expect(cf.financing.total).toBe('500.0000');
    expect(cf.netChange).toBe('750.0000');
    expect(cf.fxEffect).toBe('30.0000');
    expect([cf.openingCash, cf.closingCash, cf.difference]).toEqual(['2000.0000', '2780.0000', '0.0000']);
  });
  it('classifies accounts by default', () => {
    const base = { type: 'ASSET', controlType: 'NONE', isCashAccount: false, isAssetCost: false, isAccumulatedDepreciation: false };
    expect(defaultCashFlowClass({ ...base, controlType: 'BANK' })).toBe('CASH');
    expect(defaultCashFlowClass({ ...base, isCashAccount: true })).toBe('CASH');
    expect(defaultCashFlowClass({ ...base, isAssetCost: true })).toBe('INVESTING');
    expect(defaultCashFlowClass({ ...base, isAccumulatedDepreciation: true })).toBe('NON_CASH');
    expect(defaultCashFlowClass({ ...base, type: 'EQUITY' })).toBe('FINANCING');
    expect(defaultCashFlowClass({ ...base, controlType: 'AR_CONTROL' })).toBe('OPERATING');
    expect(d(0).isZero()).toBe(true);
  });
});
