import { GRANTABLE_ROLES, sodConflicts } from './access';

describe('separation-of-duties conflicts', () => {
  const A = 'company-a';
  const B = 'company-b';
  it('flags conflicting roles over the same company, or where either grant covers every company', () => {
    expect(sodConflicts([{ role: 'AP_OFFICER', companyId: A }], { role: 'TREASURY_OFFICER', companyId: A })).toEqual([{ roles: ['AP_OFFICER', 'TREASURY_OFFICER'], companyId: A, reason: 'records supplier invoices and releases their payment' }]);
    expect(sodConflicts([{ role: 'ACCOUNTANT', companyId: null }], { role: 'CHIEF_ACCOUNTANT', companyId: B })).toHaveLength(1);
    expect(sodConflicts([{ role: 'ACCOUNTANT', companyId: A }], { role: 'CHIEF_ACCOUNTANT', companyId: B })).toEqual([]);
  });
  it('flags an auditor who also changes the books, and an administrator who also works in them', () => {
    expect(sodConflicts([{ role: 'AUDITOR', companyId: A }], { role: 'AR_OFFICER', companyId: A })[0].reason).toMatch(/audit their own work/);
    expect(sodConflicts([{ role: 'SYSTEM_ADMIN', companyId: null }], { role: 'ACCOUNTANT', companyId: A })[0].reason).toMatch(/sets up access/);
    expect(sodConflicts([{ role: 'SYSTEM_ADMIN', companyId: null }], { role: 'AUDITOR', companyId: A })[0].reason).toMatch(/audit their own work/);
  });
  it('leaves harmless combinations alone, and never offers the integration role to people', () => {
    expect(sodConflicts([{ role: 'CLAIMS_OFFICER', companyId: A }], { role: 'DEBT_OFFICER', companyId: A })).toEqual([]);
    expect(GRANTABLE_ROLES).not.toContain('INTEGRATION_CLIENT');
  });
});
