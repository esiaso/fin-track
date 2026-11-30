import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { mapPii, PII_SEALED_KEYS, SEALED_PREFIX } from '@fintrack/shared';

/**
 * Column-level encryption for payroll PII (payee bank accounts / M-PESA numbers), AES-256-GCM.
 * Key: PII_ENCRYPTION_KEY, 32 bytes base64 (from KMS / secret store in production). Outside production a fixed
 * development key is derived so local runs and tests work; production refuses to start without a real key.
 * Ciphertext format: v1.<iv>.<tag>.<data> (base64 parts).
 */
let cached: Buffer | null = null;

function key(): Buffer {
  if (cached) return cached;
  const raw = process.env.PII_ENCRYPTION_KEY;
  if (raw) {
    const k = Buffer.from(raw, 'base64');
    if (k.length !== 32) throw new Error('PII_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
    cached = k;
  } else {
    if (process.env.NODE_ENV === 'production') throw new Error('PII_ENCRYPTION_KEY is required in production');
    cached = createHash('sha256').update('fintrack-dev-only-pii-key').digest();
  }
  return cached;
}

export function assertPiiKey(): void {
  key();
}

export function encryptPii(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

export function decryptPii(cipher: string): string {
  const [v, iv, tag, data] = cipher.split('.');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Unsupported PII ciphertext');
  const d = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

export const last4 = (s: string) => s.replace(/\s+/g, '').slice(-4);
export const mask = (l4: string) => `••••${l4}`;

/** Encrypts personal values inside an integration payload before it is stored (`pii:` + ciphertext). */
export function sealPayload<T>(payload: T): T {
  return mapPii(payload, PII_SEALED_KEYS, (v) => (v.startsWith(SEALED_PREFIX) ? v : SEALED_PREFIX + encryptPii(v))) as T;
}
/** Decrypts sealed values so a handler sees the payload as the source sent it. */
export function openPayload<T>(payload: T): T {
  return mapPii(payload, PII_SEALED_KEYS, (v) => (v.startsWith(SEALED_PREFIX) ? decryptPii(v.slice(SEALED_PREFIX.length)) : v)) as T;
}
/** For display: sealed values become "[encrypted]"; clear values (legacy rows) are masked to their last four characters. */
export function maskPayload<T>(payload: T): T {
  return mapPii(payload, PII_SEALED_KEYS, (v) => (v.startsWith(SEALED_PREFIX) ? '[encrypted]' : mask(last4(v)))) as T;
}
