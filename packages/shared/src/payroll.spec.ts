import { payrollCanonical } from './events';

describe('payrollCanonical', () => {
  it('is independent of employee and component order and amount formatting', () => {
    const a = payrollCanonical([
      { employee_ref: 'E2', net_pay: '100', lines: [{ component: 'PAYE', amount: '-0' }, { component: 'BASIC', amount: '100.5' }] },
      { employee_ref: 'E1', department_code: 'OPD', net_pay: '-5.25', lines: [{ component: 'BASIC', amount: '007' }] },
    ]);
    const b = payrollCanonical([
      { employee_ref: 'E1', department_code: 'OPD', net_pay: '-5.2500', lines: [{ component: 'BASIC', amount: '7.0000' }] },
      { employee_ref: 'E2', net_pay: '100.0000', lines: [{ component: 'BASIC', amount: '100.50' }, { component: 'PAYE', amount: '0' }] },
    ]);
    expect(a).toBe(b);
    expect(a).toBe('E1|OPD|-5.2500|BASIC=7.0000\nE2||100.0000|BASIC=100.5000,PAYE=0.0000');
  });
});
