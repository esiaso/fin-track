import request from 'supertest';
import { createHmac } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { createTestApp, TestCtx } from './helpers';
import { MemoryRateStore } from '../src/common/security';

/** Go-live hardening: security headers, token checks and rate limits on the real application. */
describe('API hardening', () => {
  let ctx: TestCtx;
  let http: ReturnType<typeof request>;
  const auth = (u: { id: string; roles: unknown[] }) => ({ Authorization: `Bearer ${ctx.token(u)}` });

  beforeAll(async () => {
    ctx = await createTestApp({
      rateLimit: { enabled: true, windowMs: 60_000, limits: { default: 5, heavy: 2, integration: 50 }, perAddress: 1000, store: new MemoryRateStore() },
    });
    http = request(ctx.app.getHttpServer());
  });
  afterAll(async () => {
    await ctx.app.close();
  });

  it('sends security headers and no-store on API responses, and hides the framework', async () => {
    const r = await http.get('/api/v1/companies').set(auth(ctx.ref.users.controller)).expect(200);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-powered-by']).toBeUndefined();
    // probes are cheap and unlimited
    const live = await http.get('/health/live').expect(200);
    expect(live.headers['ratelimit-limit']).toBeUndefined();
  });

  it('accepts only signed, unexpired tokens from the configured issuer using the pinned algorithm', async () => {
    const u = ctx.ref.users.controller;
    const jwt = ctx.app.get(JwtService);
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: u.id, roles: u.roles, iss: 'fintrack', iat: now, exp: now + 600 };
    const hs = (alg: string, body: object, secret = 'test-secret') => {
      const h = `${b64({ alg, typ: 'JWT' })}.${b64(body)}`;
      const algo = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' }[alg]!;
      return `${h}.${createHmac(algo, secret).update(h).digest('base64url')}`;
    };
    const tryToken = (t: string) => http.get('/api/v1/companies').set({ Authorization: `Bearer ${t}` });

    await tryToken(hs('HS256', claims)).expect(200);
    await tryToken(`${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`).expect(401); // unsigned
    await tryToken(hs('HS512', claims)).expect(401); // algorithm not pinned
    await tryToken(hs('HS256', claims, 'guessed-secret')).expect(401); // wrong key
    await tryToken(hs('HS256', { ...claims, iss: 'someone-else' })).expect(401); // wrong issuer
    await tryToken(hs('HS256', { ...claims, exp: now - 3600 })).expect(401); // expired
    const { exp: _exp, ...noExp } = claims;
    await tryToken(hs('HS256', noExp)).expect(401); // never expires
    await tryToken(jwt.sign({ roles: u.roles })).expect(401); // nobody
    await http.get('/api/v1/companies').expect(401);
  });

  it('rate limits each caller per minute with 429 and Retry-After, with a tighter limit on exports', async () => {
    const u = ctx.ref.users.auditor;
    const h = auth(u);
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await http.get('/api/v1/companies').set(h)).status);
    expect(codes.filter((c) => c === 200).length).toBe(5);
    const limited = await http.get('/api/v1/companies').set(h).expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body).toMatchObject({ code: 'RATE_LIMITED' });
    // another person is unaffected
    await http.get('/api/v1/companies').set(auth(ctx.ref.users.checker)).expect(200);

    // exports: two a minute in this test configuration (30 by default)
    const dpo = auth(ctx.ref.users.dpo);
    const ex = [];
    for (let i = 0; i < 3; i++) ex.push((await http.get('/api/v1/privacy/requests/00000000-0000-0000-0000-000000000000/export').set(dpo)).status);
    expect(ex.slice(0, 2).every((c) => c !== 429)).toBe(true);
    expect(ex[2]).toBe(429);
  });
});
