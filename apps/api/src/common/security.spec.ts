import { assertSecurityConfig, MemoryRateStore, rateLimit, rateTier, RateLimitOptions } from './security';

const prod = (over: Record<string, string> = {}) =>
  ({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(48), CORS_ORIGINS: 'https://fintrack.hospital.example', ...over }) as NodeJS.ProcessEnv;

describe('assertSecurityConfig', () => {
  it('accepts a sound production configuration and ignores development', () => {
    expect(() => assertSecurityConfig(prod())).not.toThrow();
    expect(() => assertSecurityConfig(prod({ OIDC_ISSUER: 'https://login.synergyone.example', OIDC_CLIENT_ID: 'fintrack-web' }))).not.toThrow();
    expect(() => assertSecurityConfig({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).not.toThrow();
  });
  it.each([
    [{ JWT_SECRET: '' }, /JWT_SECRET is not set/],
    [{ JWT_SECRET: 'change-me-dev-only' }, /development default/],
    [{ JWT_SECRET: 'short-secret' }, /at least 32/],
    [{ CORS_ORIGINS: '' }, /CORS_ORIGINS is not set/],
    [{ CORS_ORIGINS: '*' }, /no wildcard/],
    [{ CORS_ORIGINS: 'http://fintrack.local' }, /https/],
    [{ JWT_ALGORITHM: 'none' }, /cannot be "none"/],
    [{ OIDC_ISSUER: 'http://login.synergyone.local', OIDC_CLIENT_ID: 'fintrack-web' }, /OIDC_ISSUER must be an https/],
    [{ OIDC_ISSUER: 'https://login.synergyone.example' }, /OIDC_CLIENT_ID is not set/],
  ])('refuses %j in production', (over, msg) => {
    expect(() => assertSecurityConfig(prod(over))).toThrow(msg);
  });
});

describe('rateTier', () => {
  it('classifies routes', () => {
    expect(rateTier('/health/live')).toBeNull();
    expect(rateTier('/metrics')).toBeNull();
    expect(rateTier('/api/v1/integration/events')).toBe('integration');
    expect(rateTier('/api/v1/reports/runs/abc/download')).toBe('heavy');
    expect(rateTier('/api/v1/privacy/requests/abc/export')).toBe('heavy');
    expect(rateTier('/api/v1/payroll/pay-runs/abc/payment-file')).toBe('heavy');
    expect(rateTier('/api/v1/reports/packs/run')).toBe('heavy');
    expect(rateTier('/api/v1/auth/session')).toBe('heavy');
    expect(rateTier('/api/v1/auth/password-session')).toBe('heavy');
    expect(rateTier('/api/v1/auth/password')).toBe('heavy');
    expect(rateTier('/api/v1/auth/me')).toBe('default');
    expect(rateTier('/api/v1/journals')).toBe('default');
  });
});

describe('MemoryRateStore', () => {
  it('counts within a window and starts again in the next one', async () => {
    let t = 120_000;
    const s = new MemoryRateStore(() => t);
    expect(await s.hit('k', 60_000)).toBe(1);
    expect(await s.hit('k', 60_000)).toBe(2);
    expect(await s.hit('other', 60_000)).toBe(1);
    t += 60_000;
    expect(await s.hit('k', 60_000)).toBe(1);
  });
});

describe('rateLimit middleware', () => {
  const opts = (over: Partial<RateLimitOptions> = {}): RateLimitOptions => ({
    enabled: true, windowMs: 60_000, limits: { default: 2, heavy: 1, integration: 5 }, perAddress: 100, store: new MemoryRateStore(), ...over,
  });
  const call = async (mw: ReturnType<typeof rateLimit>, req: Record<string, unknown>) => {
    const headers: Record<string, string> = {};
    let status = 200;
    let body: unknown;
    let passed = false;
    const res = { setHeader: (k: string, v: string) => (headers[k] = v), status: (s: number) => ((status = s), res), json: (b: unknown) => (body = b) };
    await mw({ method: 'GET', ip: '10.0.0.1', headers: {}, ...req } as never, res as never, () => (passed = true));
    return { headers, status, body, passed };
  };

  it('returns 429 with Retry-After once a caller exceeds the tier limit', async () => {
    const mw = rateLimit(opts());
    const req = { path: '/api/v1/journals', headers: { authorization: 'Bearer aaa' } };
    expect((await call(mw, req)).passed).toBe(true);
    expect((await call(mw, req)).headers['RateLimit-Remaining']).toBe('0');
    const third = await call(mw, req);
    expect(third.passed).toBe(false);
    expect(third.status).toBe(429);
    expect(Number(third.headers['Retry-After'])).toBeGreaterThan(0);
    expect(third.body).toMatchObject({ code: 'RATE_LIMITED' });
    // a different person behind the same address has their own budget
    expect((await call(mw, { ...req, headers: { authorization: 'Bearer bbb' } })).passed).toBe(true);
  });

  it('caps an address across tokens, and never limits probes, preflights or a disabled limiter', async () => {
    const mw = rateLimit(opts({ perAddress: 3, limits: { default: 100, heavy: 100, integration: 100 } }));
    for (let i = 0; i < 3; i++) expect((await call(mw, { path: '/api/v1/journals', headers: { authorization: `Bearer t${i}` } })).passed).toBe(true);
    expect((await call(mw, { path: '/api/v1/journals', headers: { authorization: 'Bearer t9' } })).status).toBe(429);
    expect((await call(mw, { path: '/health/ready' })).passed).toBe(true);
    expect((await call(mw, { path: '/api/v1/journals', method: 'OPTIONS' })).passed).toBe(true);
    const off = rateLimit(opts({ enabled: false, limits: { default: 0, heavy: 0, integration: 0 } }));
    expect((await call(off, { path: '/api/v1/journals' })).passed).toBe(true);
  });

  it('fails open if the store errors', async () => {
    const mw = rateLimit(opts({ store: { hit: () => Promise.reject(new Error('down')) } }));
    expect((await call(mw, { path: '/api/v1/journals' })).passed).toBe(true);
  });
});
