import { decryptPii, encryptPii, last4, mask, maskPayload, openPayload, sealPayload } from './pii';

describe('PII encryption', () => {
  it('round-trips, uses a fresh IV each time and detects tampering', () => {
    const a = encryptPii('254712345678');
    const b = encryptPii('254712345678');
    expect(a).not.toBe(b);
    expect(a).not.toContain('254712345678');
    expect(decryptPii(a)).toBe('254712345678');
    const parts = a.split('.');
    const flipped = Buffer.from(parts[3], 'base64');
    flipped[0] ^= 1;
    expect(() => decryptPii([parts[0], parts[1], parts[2], flipped.toString('base64')].join('.'))).toThrow();
    expect(mask(last4('0123 4567 8901'))).toBe('••••8901');
  });
});

describe('integration payload sealing', () => {
  const payload = { company_code: 'HOSP', employees: [{ employee_ref: 'E1', payee: { payment_method: 'MPESA', payee_account: '254712345678' } }] };
  it('encrypts payee numbers for storage and restores them for the handler', () => {
    const sealed = sealPayload(payload);
    expect(JSON.stringify(sealed)).not.toContain('254712345678');
    expect(sealed.employees[0].payee.payee_account.startsWith('pii:v1.')).toBe(true);
    expect(sealPayload(sealed)).toEqual(sealed); // sealing twice changes nothing
    expect(openPayload(sealed)).toEqual(payload);
  });
  it('masks for display: sealed values say encrypted, legacy clear values show the last four only', () => {
    expect(maskPayload(sealPayload(payload)).employees[0].payee.payee_account).toBe('[encrypted]');
    expect(maskPayload(payload).employees[0].payee.payee_account).toBe('••••5678');
  });
});
