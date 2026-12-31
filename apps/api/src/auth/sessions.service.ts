import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomUUID } from 'crypto';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { OidcService } from './oidc.service';
import { AuthUser, RoleGrant } from './auth.types';

export const CALLBACK_PATH = '/login/callback';
const sessionTtlSeconds = () => {
  const v = Number(process.env.SESSION_TTL_SECONDS ?? 8 * 3600);
  return Number.isFinite(v) && v >= 300 ? Math.min(Math.floor(v), 24 * 3600) : 8 * 3600;
};
/** How long the guard trusts its last look at a session or user before checking the database again. */
const checkCacheMs = () => { const v = Number(process.env.AUTH_CHECK_CACHE_MS ?? 15_000); return Number.isFinite(v) && v >= 0 ? Math.min(v, 60_000) : 15_000; };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** Web app addresses a sign-in may return to: the CORS origins, each with the callback path. */
export const allowedRedirects = (env: NodeJS.ProcessEnv = process.env) =>
  (env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean).map((o) => `${o}${CALLBACK_PATH}`);

/**
 * Tokens FinTrack did not issue itself (no session id) are accepted outside production, and in production only
 * while single sign-on is not configured. AUTH_DIRECT_TOKENS=true|false overrides this.
 */
export const directTokensAllowed = (env: NodeJS.ProcessEnv = process.env) =>
  env.AUTH_DIRECT_TOKENS ? env.AUTH_DIRECT_TOKENS === 'true' : !(env.NODE_ENV === 'production' && !!env.OIDC_ISSUER);

export interface SignInInput { code: string; codeVerifier: string; redirectUri: string; nonce: string }
export interface ClientInfo { address?: string; userAgent?: string }

/**
 * FinTrack sessions, and signing in through SynergyOne single sign-on (A-SSO-01..05); passwords are in PasswordsService. The identity provider says who the
 * person is; FinTrack decides what they may do, from its own users and role assignments.
 */
@Injectable()
export class SessionsService {
  private readonly checks = new Map<string, { at: number; ok: boolean }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly jwt: JwtService,
    private readonly oidc: OidcService,
  ) {}

  /** Public settings for the sign-in page. Nothing secret. */
  async config() {
    const s = this.oidc.settings();
    if (!s) return { enabled: false, directTokens: directTokensAllowed() };
    const meta = await this.oidc.metadata().catch(() => null);
    return {
      enabled: !!meta,
      issuer: s.issuer,
      clientId: s.clientId,
      scopes: s.scopes,
      authorizationEndpoint: meta?.authorization_endpoint ?? null,
      endSessionEndpoint: meta?.end_session_endpoint ?? null,
      directTokens: directTokensAllowed(),
    };
  }

  async signIn(input: SignInInput, client: ClientInfo) {
    if (!allowedRedirects().includes(input.redirectUri)) throw new DomainError('SSO_REFUSED', 'This sign-in cannot return to that address.', 400);
    const id = await this.oidc.exchange(input.code, input.codeVerifier, input.redirectUri, input.nonce);
    const subjectRef = hash(`${this.oidc.settings()!.issuer}|${id.sub}`).slice(0, 32);

    type Refusal = { code: string; message: string; reason: string; userId?: string };
    const outcome = await this.prisma.tx(async (tx): Promise<{ refusal: Refusal } | { ok: { token: string; expiresAt: string; user: { id: string; email: string; displayName: string } } }> => {
      const refuse = (code: string, message: string, reason: string, userId?: string) => ({ refusal: { code, message, reason, userId } });
      let user = await tx.user.findUnique({ where: { externalSubject: id.sub }, include: { roles: true } });
      let linked = false;
      if (!user) {
        // First sign-in: link to the FinTrack user with the same, verified email address.
        if (!id.email) return refuse('SSO_NO_USER', 'Your SynergyOne account has no email address that FinTrack knows. Ask the finance systems administrator to add you.', 'no email claim');
        if (id.emailVerified === false) return refuse('SSO_NO_USER', 'Your SynergyOne email address is not verified.', 'email not verified');
        const byEmail = await tx.user.findFirst({ where: { email: { equals: id.email, mode: 'insensitive' } }, include: { roles: true } });
        if (!byEmail) return refuse('SSO_NO_USER', 'You do not have a FinTrack account. Ask the finance systems administrator to add you.', 'unknown user');
        if (byEmail.externalSubject && byEmail.externalSubject !== id.sub) return refuse('SSO_IDENTITY_MISMATCH', 'This FinTrack account is linked to a different SynergyOne identity.', 'linked to another subject', byEmail.id);
        user = byEmail;
        linked = true;
      }
      if (!user.active) return refuse('SSO_USER_INACTIVE', 'Your FinTrack account is disabled.', 'inactive', user.id);
      if (!user.roles.length) return refuse('SSO_NO_ROLES', 'You have no FinTrack roles yet. Ask the finance systems administrator to grant one.', 'no roles', user.id);

      if (linked) await tx.user.update({ where: { id: user.id }, data: { externalSubject: id.sub } });
      return { ok: await this.open(tx, user, client, 'SSO', { linked }) };
    });
    if ('ok' in outcome) return outcome.ok;
    // Refusals are recorded in their own transaction, so the record survives the refusal.
    const r = outcome.refusal;
    await this.prisma.tx((tx) => this.audit.record(tx, { actorId: r.userId ?? null, action: 'SIGN_IN_REFUSED', entityType: 'auth_session', entityId: r.userId ?? subjectRef, data: { reason: r.reason } }));
    throw new DomainError(r.code, r.message, 403);
  }

  /** Opens a session for someone whose identity was just checked, and signs its token. */
  async open(tx: Tx, user: { id: string; email: string; displayName: string; roles: RoleGrant[] }, client: ClientInfo, method: 'SSO' | 'PASSWORD', note: Record<string, unknown> = {}) {
    const ttl = sessionTtlSeconds();
    const now = new Date();
    const session = await tx.authSession.create({
      data: { id: randomUUID(), userId: user.id, method, createdAt: now, expiresAt: new Date(now.getTime() + ttl * 1000), addressHash: client.address ? hash(client.address) : null, userAgent: client.userAgent?.slice(0, 200) ?? null },
    });
    await tx.user.update({ where: { id: user.id }, data: { lastSignInAt: now } });
    await this.audit.record(tx, { actorId: user.id, action: 'SIGN_IN', entityType: 'auth_session', entityId: session.id, data: { ...note, method, expiresAt: session.expiresAt.toISOString() } });
    const roles: RoleGrant[] = user.roles.map((r) => ({ role: r.role, companyId: r.companyId, facilityId: r.facilityId }));
    const token = this.jwt.sign({ sub: user.id, sid: session.id, email: user.email, name: user.displayName, roles }, { expiresIn: ttl });
    return { token, expiresAt: session.expiresAt.toISOString(), user: { id: user.id, email: user.email, displayName: user.displayName } };
  }

  /** Drops cached session checks, so sessions ended elsewhere stop working at once on this server. */
  forget() {
    this.checks.clear();
  }

  async signOut(user: AuthUser) {
    if (!user.sessionId) return { signedOut: false };
    await this.prisma.tx(async (tx) => {
      const n = await tx.authSession.updateMany({ where: { id: user.sessionId!, userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: 'SIGNED_OUT' } });
      if (n.count) await this.audit.record(tx, { actorId: user.id, action: 'SIGN_OUT', entityType: 'auth_session', entityId: user.sessionId! });
    });
    this.checks.delete(`s:${user.sessionId}`);
    return { signedOut: true };
  }

  async me(user: AuthUser) {
    const u = await this.prisma.user.findUnique({ where: { id: user.id }, select: { id: true, email: true, username: true, displayName: true, lastSignInAt: true, passwordHash: true } });
    const s = user.sessionId ? await this.prisma.authSession.findUnique({ where: { id: user.sessionId }, select: { method: true, createdAt: true, expiresAt: true } }) : null;
    const { passwordHash, ...known } = u ?? { id: user.id, email: user.email ?? null, passwordHash: null };
    return { user: known, roles: user.roles, session: s, singleSignOn: s?.method === 'SSO', hasPassword: !!passwordHash };
  }

  /** Ends every open session of a user (when they leave, or a device is lost). */
  async revokeAll(actor: AuthUser, userId: string, reason: string) {
    const n = await this.prisma.tx(async (tx) => {
      const r = await tx.authSession.updateMany({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } }, data: { revokedAt: new Date(), revokedReason: reason.slice(0, 200) } });
      await this.audit.record(tx, { actorId: actor.id, action: 'SESSIONS_REVOKED', entityType: 'user', entityId: userId, data: { sessions: r.count, reason } });
      return r.count;
    });
    for (const k of [...this.checks.keys()]) if (k.startsWith('s:') || k === `u:${userId}`) this.checks.delete(k);
    return { revoked: n };
  }

  /**
   * Used by the guard on every request. A session token is good while its session is open and its user active;
   * a direct token is refused only if its user exists and is disabled. Results are cached for a few seconds.
   */
  async isCurrent(userId: string, sessionId?: string): Promise<boolean> {
    const key = sessionId ? `s:${sessionId}` : `u:${userId}`;
    const hit = this.checks.get(key);
    if (hit && Date.now() - hit.at < checkCacheMs()) return hit.ok;
    let ok: boolean;
    if (sessionId) {
      const s = await this.prisma.authSession.findUnique({ where: { id: sessionId }, select: { userId: true, revokedAt: true, expiresAt: true, user: { select: { active: true } } } });
      ok = !!s && s.userId === userId && !s.revokedAt && s.expiresAt > new Date() && s.user.active;
    } else {
      const u = /^[0-9a-f-]{36}$/i.test(userId) ? await this.prisma.user.findUnique({ where: { id: userId }, select: { active: true } }) : null;
      ok = !u || u.active;
    }
    if (this.checks.size > 10_000) this.checks.clear();
    this.checks.set(key, { at: Date.now(), ok });
    return ok;
  }
}
