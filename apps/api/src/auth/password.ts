import { randomBytes, randomInt, scrypt, ScryptOptions, timingSafeEqual } from 'crypto';

/** scrypt at the OWASP-recommended cost (N=2^15, r=8, p=3: 32 MiB a guess). The cost is stored with each hash. */
const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEY_BYTES = 32;

const derive = (password: string, salt: Buffer, o: ScryptOptions) =>
  new Promise<Buffer>((ok, fail) => scrypt(password.normalize('NFKC'), salt, KEY_BYTES, { ...o, maxmem: 256 * (o.N ?? 1) * (o.r ?? 1) }, (e, k) => (e ? fail(e) : ok(k))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

let dummy: Promise<string> | undefined;

/** With no hash (unknown person, no password) it still does the work, so the time taken gives nothing away. */
export async function verifyPassword(hash: string | null | undefined, password: string): Promise<boolean> {
  const [, N, r, p, salt, key] = (hash ?? (await (dummy ??= hashPassword(randomBytes(16).toString('hex'))))).split('$');
  const expected = Buffer.from(key ?? '', 'base64url');
  const actual = await derive(password, Buffer.from(salt ?? '', 'base64url'), { N: Number(N), r: Number(r), p: Number(p) });
  return !!hash && expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Letters and digits that are not confused when read out or copied by hand; about 78 bits. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export function temporaryPassword(): string {
  for (;;) {
    const p = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');
    if (/\d/.test(p) && /[a-z]/.test(p)) return p;
  }
}
