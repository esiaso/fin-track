import { addIsoDays, mapPii, RETENTION_CLASSES, DATA_REQUEST_DUE_DAYS } from './privacy';

describe('privacy helpers', () => {
  it('maps personal keys at any depth without touching the input', () => {
    const input = { company_code: 'X', employees: [{ employee_ref: 'E1', payee: { payee_account: '254700000001', payment_method: 'MPESA' } }] };
    const out = mapPii(input, ['payee_account'], (v) => `sealed(${v.slice(-4)})`) as typeof input;
    expect(out.employees[0].payee.payee_account).toBe('sealed(0001)');
    expect(out.employees[0].employee_ref).toBe('E1');
    expect(input.employees[0].payee.payee_account).toBe('254700000001');
  });
  it('leaves non-string values under a personal key alone', () => {
    expect(mapPii({ patient_ref: null, n: [1, 'a'] }, ['patient_ref'], () => 'x')).toEqual({ patient_ref: null, n: [1, 'a'] });
  });
  it('defaults respect each class minimum, and financial records are never purged automatically', () => {
    for (const c of RETENTION_CLASSES) expect(c.defaultDays).toBeGreaterThanOrEqual(c.minDays);
    expect(RETENTION_CLASSES.find((c) => c.code === 'FINANCIAL_RECORDS')?.action).toBe('REVIEW');
  });
  it('computes request due dates', () => {
    expect(addIsoDays('2026-12-28', DATA_REQUEST_DUE_DAYS.ACCESS)).toBe('2027-01-04');
  });
});
