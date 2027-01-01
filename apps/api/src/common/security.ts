import { createHash } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import IORedis from 'ioredis';

/**
 * Go-live hardening for the HTTP surface: security headers, request rate limits and a start-up check of the
 * security settings. Kept free of Nest so it can be unit-tested and reused by the worker.
 */

const DEV_JWT_SECRET = 'change-me-dev-only';
const isProd = () => process.env.NODE_ENV === 'production';

/** Refuse to start in production with settings that would make tokens forgeable or the API callable from anywhere. */
export function assertSecurityConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const problems: string[] = [];
  const secret = env.JWT_SECRET ?? '';
  if (!secret || secret === DEV_JWT_SECRET) problems.push('JWT_SECRET is not set (or is the development default)');
  else if (secret.length < 32) problems.push('JWT_SECRET must be at least 32 characters');
  const origins = (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  if (!origins.length) problems.push('CORS_ORIGINS is not set');
  if (origins.some((o) => o === '*' || o.startsWith('http://'))) problems.push('CORS_ORIGINS must list https:// origins only, with no wildcard');
  if ((env.JWT_ALGORITHM ?? 'HS256') === 'none') problems.push('JWT_ALGORITHM cannot be "none"');
  if (env.OIDC_ISSUER && !env.OIDC_ISSUER.startsWith('https://')) problems.push('OIDC_ISSUER must be an https:// address');
  if (env.OIDC_ISSUER && !env.OIDC_CLIENT_ID) problems.push('OIDC_CLIENT_ID is not set');
  if (problems.length) throw new Error(`Refusing to start: ${problems.join('; ')}.`);
}

/** Paths that are never rate limited and carry no API caching rules (probes and Prometheus). */
const OPS_PATH = /^\/(health\/(live|ready)|metrics)(\/|$)/;
const DOCS_PATH = /^\/api\/docs(\/|-json|$)/;

/** Security headers on every response. The API serves JSON only, so its CSP forbids everything. */
export function securityHeaders() {
  const hsts = isProd();
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!DOCS_PATH.test(req.path)) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    }
    // Financial and personal data must not sit in shared or browser caches.
    if (req.path.startsWith('/api/v1/')) res.setHeader('Cache-Control', 'no-store');
    next();
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Rate limiting (fixed one-minute windows)
// ---------------------------------------------------------------------------------------------------------------

export interface RateStore {
  /** Adds one hit to `key` in the current window and returns the count so far. */
  hit(key: string, windowMs: number): Promise<number>;
}

export class MemoryRateStore implements RateStore {
  private readonly windows = new Map<string, { slot: number; count: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowMs: number): Promise<number> {
    const slot = Math.floor(this.now() / windowMs);
    if (this.windows.size > 50_000) for (const [k, w] of this.windows) if (w.slot < slot) this.windows.delete(k);
    const w = this.windows.get(key);
    if (!w || w.slot !== slot) {
      this.windows.set(key, { slot, count: 1 });
      return 1;
    }
    return ++w.count;
  }
}

/** Shared across API replicas. If Redis is unreachable the limiter falls back to per-process counting. */
export class RedisRateStore implements RateStore {
  private readonly fallback = new MemoryRateStore();
  constructor(private readonly redis: IORedis) {}

  async hit(key: string, windowMs: number): Promise<number> {
    const slot = Math.floor(Date.now() / windowMs);
    const k = `ft:rl:${key}:${slot}`;
    try {
      const res = await this.redis.multi().incr(k).pexpire(k, windowMs).exec();
      const count = Number(res?.[0]?.[1]);
      if (Number.isFinite(count)) return count;
    } catch {
      /* fall through */
    }
    return this.fallback.hit(key, windowMs);
  }
}

export type RateTier = 'default' | 'heavy' | 'integration';

export interface RateLimitOptions {
  enabled: boolean;
  windowMs: number;
  limits: Record<RateTier, number>;
  /** Ceiling per client address across all tokens, so made-up tokens cannot dodge the per-caller limit. */
  perAddress: number;
  store: RateStore;
}

/** Sign-in attempts, exports, downloads, payment files and pack builds: expensive, or the main way in or out. */
const SIGN_IN = /\/auth\/(session|password-session|password)$/;
const HEAVY = /\/auth\/(session|password-session|password)$|\/(export|download|payment-file)(\/|$)|\/packs\/run$|\/retention\/run$|\/run-now$/;

export function rateTier(path: string): RateTier | null {
  if (OPS_PATH.test(path)) return null;
  if (path.startsWith('/api/v1/integration/')) return 'integration';
  if (HEAVY.test(path)) return 'heavy';
  return 'default';
}

const envInt = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
};

export function rateLimitOptionsFromEnv(): RateLimitOptions {
  const enabled = process.env.RATE_LIMIT_ENABLED ? process.env.RATE_LIMIT_ENABLED === 'true' : process.env.NODE_ENV !== 'test';
  const useRedis = enabled && process.env.NODE_ENV !== 'test' && (process.env.RATE_LIMIT_STORE ?? 'redis') === 'redis' && !!process.env.REDIS_URL;
  const store: RateStore = useRedis
    ? new RedisRateStore(new IORedis(process.env.REDIS_URL!, { enableOfflineQueue: false, maxRetriesPerRequest: 1, lazyConnect: false }).on('error', () => undefined))
    : new MemoryRateStore();
  return {
    enabled,
    windowMs: 60_000,
    limits: {
      default: envInt('RATE_LIMIT_PER_MIN', 600),
      heavy: envInt('RATE_LIMIT_HEAVY_PER_MIN', 30),
      integration: envInt('RATE_LIMIT_INTEGRATION_PER_MIN', 3000),
    },
    perAddress: envInt('RATE_LIMIT_ADDRESS_PER_MIN', 6000),
    store,
  };
}

/** Who is calling: the bearer token when there is one (people behind one hospital NAT get their own budgets). */
function caller(req: Request): string {
  // Sign-in attempts always count against the address: a made-up token must not buy a fresh budget of guesses.
  if (SIGN_IN.test(req.path)) return `a:${req.ip ?? 'unknown'}`;
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return `t:${createHash('sha256').update(auth.slice(7)).digest('hex').slice(0, 32)}`;
  return `a:${req.ip ?? 'unknown'}`;
}

export function rateLimit(opts: RateLimitOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const tier = opts.enabled && req.method !== 'OPTIONS' ? rateTier(req.path) : null;
    if (!tier) return next();
    try {
      const limit = opts.limits[tier];
      const [count, perAddr] = await Promise.all([
        opts.store.hit(`${tier}:${caller(req)}`, opts.windowMs),
        opts.store.hit(`ip:${req.ip ?? 'unknown'}`, opts.windowMs),
      ]);
      const resetSeconds = Math.ceil((opts.windowMs - (Date.now() % opts.windowMs)) / 1000);
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
      res.setHeader('RateLimit-Reset', String(resetSeconds));
      if (count > limit || perAddr > opts.perAddress) {
        res.setHeader('Retry-After', String(resetSeconds));
        res.status(429).json({ code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.', details: { retryAfterSeconds: resetSeconds } });
        return;
      }
    } catch {
      /* never block traffic because the limiter itself failed */
    }
    next();
  };
}
