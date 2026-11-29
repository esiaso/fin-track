import { decryptPii, encryptPii, last4, mask } from './pii';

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
