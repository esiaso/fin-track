import request from 'supertest';
import { randomBytes, randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';
import { DevIdp, pkce, startDevIdp } from '../scripts/dev-idp';
import { OidcService } from '../src/auth/oidc.service';

describe('SynergyOne single sign-on (OpenID Connect)', () => {
  let ctx: TestCtx;
  let idp: DevIdp;
  const http = () => request(ctx.app.getHttpServer());
  const callback = 'http://localhost:3000/login/callback';
  const env = { OIDC_ISSUER: process.env.OIDC_ISSUER, OIDC_CLIENT_ID: process.env.OIDC_CLIENT_ID, CORS_ORIGINS: process.env.CORS_ORIGINS, AUTH_CHECK_CACHE_MS: process.env.AUTH_CHECK_CACHE_MS, AUTH_DIRECT_TOKENS: process.env.AUTH_DIRECT_TOKENS };
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const email = async (key: keyof TestCtx['ref']['users']) => (await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.ref.users[key].id } })).email;

  /** What the web app does: PKCE + nonce, the provider signs the person in, then FinTrack exchanges the code. */
  function signIn(identity: { sub: string; email?: string; email_verified?: boolean }, tweak: { nonce?: string; verifier?: string; redirectUri?: string } = {}) {
    const p = pkce();
    const nonce = randomBytes(16).toString('base64url');
    const code = idp.issueCode(identity, { redirectUri: callback, nonce, codeVerifier: p.verifier });
    return http().post('/api/v1/auth/session').send({ code, codeVerifier: tweak.verifier ?? p.verifier, redirectUri: tweak.redirectUri ?? callback, nonce: tweak.nonce ?? nonce });
  }
  const audits = (action: string, entityId: string) => ctx.prisma.auditLog.findMany({ where: { action, entityId } });

  beforeAll(async () => {
    idp = await startDevIdp();
    Object.assign(process.env, { OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: idp.clientId, CORS_ORIGINS: 'http://localhost:3000', AUTH_CHECK_CACHE_MS: '0' });
    ctx = await createTestApp();
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await ctx?.app.close();
    await idp?.close();
  });

  it('publishes the provider settings for the sign-in page, and nothing secret', async () => {
    const r = await http().get('/api/v1/auth/config').expect(200);
    expect(r.body).toEqual({ enabled: true, issuer: idp.issuer, clientId: 'fintrack-web', scopes: 'openid email profile', authorizationEndpoint: `${idp.issuer}/authorize`, endSessionEndpoint: `${idp.issuer}/logout`, directTokens: true, passwordLogin: true });
  });

  it('links the provider identity to the FinTrack user by email at first sign-in, and by subject after that', async () => {
    const mail = await email('maker');
    const sub = `s1|${randomUUID()}`;
    const r = await signIn({ sub, email: mail.toUpperCase(), email_verified: true }).expect(201);
    expect(r.body.user).toMatchObject({ id: ctx.ref.users.maker.id, email: mail });
    const me = await http().get('/api/v1/auth/me').set(auth(r.body.token)).expect(200);
    expect(me.body).toMatchObject({ singleSignOn: true, user: { id: ctx.ref.users.maker.id } });
    expect(me.body.roles).toEqual([{ role: 'ACCOUNTANT', companyId: ctx.ref.company.id, facilityId: null }]);
    // the session token works on the rest of the API with the user's FinTrack roles
    await http().get(`/api/v1/journals?companyId=${ctx.ref.company.id}`).set(auth(r.body.token)).expect(200);

    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.ref.users.maker.id } });
    expect(user.externalSubject).toBe(sub);
    expect(user.lastSignInAt).not.toBeNull();
    const sid = (await ctx.prisma.authSession.findFirstOrThrow({ where: { userId: user.id } })).id;
    expect(await audits('SIGN_IN', sid)).toHaveLength(1);

    // later sign-ins follow the subject, even if the email at the provider changed
    await signIn({ sub, email: 'renamed@elsewhere.example' }).expect(201);
    // another identity cannot take over the account through the same email
    const other = await signIn({ sub: `s2|${randomUUID()}`, email: mail }).expect(403);
    expect(other.body.code).toBe('SSO_IDENTITY_MISMATCH');
  });

  it('refuses people FinTrack does not know, unverified emails and disabled accounts, and records each refusal', async () => {
    const unknownSub = `s3|${randomUUID()}`;
    const r = await signIn({ sub: unknownSub, email: 'stranger@example.com', email_verified: true }).expect(403);
    expect(r.body.code).toBe('SSO_NO_USER');
    expect(await ctx.prisma.auditLog.count({ where: { action: 'SIGN_IN_REFUSED', data: { path: ['reason'], equals: 'unknown user' } } })).toBeGreaterThan(0);
    expect((await signIn({ sub: `s4|${randomUUID()}`, email: await email('auditor'), email_verified: false }).expect(403)).body.code).toBe('SSO_NO_USER');
    expect((await signIn({ sub: `s5|${randomUUID()}` }).expect(403)).body.code).toBe('SSO_NO_USER');

    await ctx.prisma.user.update({ where: { id: ctx.ref.users.claimsOfficer.id }, data: { active: false } });
    const off = await signIn({ sub: `s6|${randomUUID()}`, email: await email('claimsOfficer') }).expect(403);
    expect(off.body.code).toBe('SSO_USER_INACTIVE');
    expect(await audits('SIGN_IN_REFUSED', ctx.ref.users.claimsOfficer.id)).toHaveLength(1);
    // a disabled user's existing tokens stop working too, including tokens FinTrack did not issue itself
    await http().get('/api/v1/auth/me').set(auth(ctx.token(ctx.ref.users.claimsOfficer))).expect(401);
    await ctx.prisma.user.update({ where: { id: ctx.ref.users.claimsOfficer.id }, data: { active: true } });
  });

  it('accepts a code only once, only with its PKCE verifier and nonce, and only for the web app callback', async () => {
    const mail = await email('checker');
    const p = pkce();
    const nonce = randomBytes(16).toString('base64url');
    const code = idp.issueCode({ sub: `s7|${randomUUID()}`, email: mail }, { redirectUri: callback, nonce, codeVerifier: p.verifier });
    const body = { code, codeVerifier: p.verifier, redirectUri: callback, nonce };
    await http().post('/api/v1/auth/session').send({ ...body, codeVerifier: pkce().verifier }).expect(401); // wrong verifier (the code is now spent)
    await http().post('/api/v1/auth/session').send(body).expect(401); // replay
    expect((await signIn({ sub: `s8|${randomUUID()}`, email: mail }, { nonce: randomBytes(16).toString('base64url') }).expect(401)).body.code).toBe('SSO_REFUSED');
    expect((await signIn({ sub: `s9|${randomUUID()}`, email: mail }, { redirectUri: 'https://evil.example/login/callback' }).expect(400)).body.code).toBe('SSO_REFUSED');
    await http().post('/api/v1/auth/session').send({ code: 'x', codeVerifier: 'short', redirectUri: callback, nonce }).expect(400); // validation
  });

  it('checks the ID token itself: issuer, audience, expiry and signature', async () => {
    const oidc = ctx.app.get(OidcService);
    const id = { sub: 'abc', email: 'a@b.c' };
    await expect(oidc.verifyIdToken(await idp.signIdToken(id, { nonce: 'n'.repeat(16) }), 'n'.repeat(16))).resolves.toMatchObject({ sub: 'abc' });
    await expect(oidc.verifyIdToken(await idp.signIdToken(id, { nonce: 'n'.repeat(16), audience: 'another-app' }), 'n'.repeat(16))).rejects.toMatchObject({ code: 'SSO_REFUSED' });
    await expect(oidc.verifyIdToken(await idp.signIdToken(id, { nonce: 'n'.repeat(16), issuer: 'https://evil.example' }), 'n'.repeat(16))).rejects.toMatchObject({ code: 'SSO_REFUSED' });
    await expect(oidc.verifyIdToken(await idp.signIdToken(id, { nonce: 'n'.repeat(16), expiresIn: '-5m' }), 'n'.repeat(16))).rejects.toMatchObject({ code: 'SSO_REFUSED' });
    // a token FinTrack itself could sign (HS256 with the API secret) is no proof of identity
    const forged = ctx.app.get(require('@nestjs/jwt').JwtService).sign({ sub: 'abc', nonce: 'n'.repeat(16) }, { issuer: idp.issuer, audience: idp.clientId });
    await expect(oidc.verifyIdToken(forged, 'n'.repeat(16))).rejects.toMatchObject({ code: 'SSO_REFUSED' });
  });

  it('ends the session on sign-out, and lets an administrator end all of a user’s sessions', async () => {
    const mail = await email('treasury');
    const sub = `s10|${randomUUID()}`;
    const a = (await signIn({ sub, email: mail }).expect(201)).body.token;
    const b = (await signIn({ sub, email: mail }).expect(201)).body.token;
    await http().post('/api/v1/auth/logout').set(auth(a)).expect(200, { signedOut: true });
    await http().get('/api/v1/auth/me').set(auth(a)).expect(401);
    await http().get('/api/v1/auth/me').set(auth(b)).expect(200);

    const target = ctx.ref.users.treasury.id;
    await http().post(`/api/v1/auth/users/${target}/revoke-sessions`).set(auth(ctx.token(ctx.ref.users.maker))).send({ reason: 'Laptop lost' }).expect(403);
    const r = await http().post(`/api/v1/auth/users/${target}/revoke-sessions`).set(auth(ctx.token(ctx.ref.users.controller))).send({ reason: 'Laptop lost' }).expect(200);
    expect(r.body).toEqual({ revoked: 1 });
    await http().get('/api/v1/auth/me').set(auth(b)).expect(401);
    expect(await audits('SESSIONS_REVOKED', target)).toHaveLength(1);
    expect(await ctx.prisma.authSession.count({ where: { userId: target, revokedAt: null } })).toBe(0);
  });

  it('can refuse tokens that did not come through single sign-on', async () => {
    const direct = ctx.token(ctx.ref.users.auditor);
    await http().get('/api/v1/auth/me').set(auth(direct)).expect(200);
    process.env.AUTH_DIRECT_TOKENS = 'false';
    try {
      const r = await http().get('/api/v1/auth/me').set(auth(direct)).expect(401);
      expect(r.body.message).toBe('Sign in through SynergyOne');
      const sso = (await signIn({ sub: `s11|${randomUUID()}`, email: await email('auditor') }).expect(201)).body.token;
      await http().get('/api/v1/auth/me').set(auth(sso)).expect(200);
    } finally {
      delete process.env.AUTH_DIRECT_TOKENS;
    }
  });

  it('says plainly when the provider cannot be reached', async () => {
    const issuer = process.env.OIDC_ISSUER;
    process.env.OIDC_ISSUER = 'http://127.0.0.1:9';
    try {
      const r = await signIn({ sub: 'x', email: 'x@y.z' }).expect(503);
      expect(r.body.code).toBe('SSO_UNAVAILABLE');
      expect((await http().get('/api/v1/auth/config').expect(200)).body.enabled).toBe(false);
    } finally {
      process.env.OIDC_ISSUER = issuer;
    }
  });
});
