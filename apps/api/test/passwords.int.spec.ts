import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';
import { createAdmin, resetPassword } from '../src/cli/create-admin';

describe('username and password sign-in', () => {
  let ctx: TestCtx;
  const prev = { AUTH_CHECK_CACHE_MS: process.env.AUTH_CHECK_CACHE_MS, AUTH_PASSWORD_LOGIN: process.env.AUTH_PASSWORD_LOGIN };
  type Who = keyof TestCtx['ref']['users'];
  const http = () => request(ctx.app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const as = (who: Who) => bearer(ctx.token(ctx.ref.users[who]));
  const signIn = (username: string, password: string, newPassword?: string) => http().post('/api/v1/auth/password-session').send({ username, password, newPassword });
  const ask = (who: Who, userId: string) => http().post('/api/v1/access/requests').set(as(who)).send({ userId, kind: 'PASSWORD', justification: 'Forgot the password' });
  const approve = (who: Who, id: string) => http().post(`/api/v1/access/requests/${id}/approve`).set(as(who)).send({});
  const GOOD = 'maize-river-41-lamp';

  /** A person with a role and a password of their own. */
  async function person() {
    const username = `u${randomUUID().slice(0, 8)}`;
    const p = (await http().post('/api/v1/access/users').set(as('admin')).send({ email: `${username}@hospital.example`, displayName: 'Pat Doe', username }).expect(201)).body as { id: string; email: string };
    await ctx.prisma.roleAssignment.create({ data: { userId: p.id, role: 'ACCOUNTANT', companyId: ctx.ref.company.id } });
    const issued = (await approve('controller', (await ask('admin', p.id).expect(201)).body.id).expect(201)).body as { temporaryPassword: string };
    return { ...p, username, temporary: issued.temporaryPassword };
  }
  const settled = async () => {
    const p = await person();
    const token = (await signIn(p.username, p.temporary, GOOD).expect(200)).body.token as string;
    return { ...p, token };
  };

  beforeAll(async () => {
    process.env.AUTH_CHECK_CACHE_MS = '0';
    ctx = await createTestApp();
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(prev)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await ctx?.app.close();
  });

  it('issues a temporary password only when a second person approves, and it must be replaced at first use', async () => {
    const p = await person();
    expect(p.temporary).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
    const stored = await ctx.prisma.user.findUniqueOrThrow({ where: { id: p.id } });
    expect(stored.passwordHash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(await ctx.prisma.auditLog.findMany({ where: { OR: [{ entityId: p.id }, { actorId: ctx.ref.users.controller.id }] } }), (_, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain(p.temporary);

    const first = await signIn(p.username, p.temporary).expect(200);
    expect(first.body).toEqual({ passwordChangeRequired: true });
    expect((await signIn(p.username, p.temporary, 'short').expect(422)).body.code).toBe('PASSWORD_POLICY');
    expect((await signIn(p.username, p.temporary, p.temporary).expect(422)).body.code).toBe('PASSWORD_POLICY');
    const r = (await signIn(p.username, p.temporary, GOOD).expect(200)).body;
    const me = (await http().get('/api/v1/auth/me').set(bearer(r.token)).expect(200)).body;
    expect(me).toMatchObject({ user: { id: p.id, username: p.username }, session: { method: 'PASSWORD' }, singleSignOn: false, hasPassword: true });
    expect(JSON.stringify(me)).not.toContain('scrypt');
    await http().get(`/api/v1/journals?companyId=${ctx.ref.company.id}`).set(bearer(r.token)).expect(200);

    await signIn(p.username, p.temporary).expect(401); // the temporary one is spent
    await signIn(p.email.toUpperCase(), GOOD).expect(200); // the email works as well
    await http().post('/api/v1/auth/logout').set(bearer(r.token)).expect(200);
    await http().get('/api/v1/auth/me').set(bearer(r.token)).expect(401);
  });

  it('keeps maker and checker apart for passwords', async () => {
    const target = ctx.ref.users.controller.id;
    await ask('admin', ctx.ref.users.admin.id).expect(403); // not for yourself
    await ask('maker', target).expect(403);
    const bare = await ctx.prisma.user.create({ data: { email: `bare-${randomUUID().slice(0, 8)}@hospital.example`, displayName: 'No Roles' } });
    await ask('admin', bare.id).expect(409); // a role first
    const r = (await ask('admin', target).expect(201)).body;
    await approve('admin', r.id).expect(403);
    expect((await approve('controller', r.id).expect(403)).body.code).toBe('SOD_VIOLATION'); // nor about yourself
    await http().post(`/api/v1/access/requests/${r.id}/cancel`).set(as('admin')).expect(201);
  });

  it('gives the same answer for an unknown person, a wrong password, no password and a locked account', async () => {
    const p = await settled();
    const answers = [
      await signIn('nobody-here', GOOD),
      await signIn(p.username, 'wrong-password-1'),
      await signIn((await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.ref.users.auditor.id } })).email, GOOD),
    ];
    for (let i = 0; i < 4; i++) await signIn(p.username, 'wrong-password-1');
    answers.push(await signIn(p.username, GOOD)); // the fifth wrong attempt locked it
    expect(answers.map((a) => [a.status, a.body.code, a.body.message])).toEqual(answers.map(() => [401, 'SIGN_IN_FAILED', answers[0].body.message]));
    const reasons = (await ctx.prisma.auditLog.findMany({ where: { action: 'SIGN_IN_REFUSED', entityId: p.id } })).map((a) => (a.data as { reason: string }).reason);
    expect(reasons.filter((r) => r === 'wrong password')).toHaveLength(5);
    expect(reasons).toContain('locked');

    await ctx.prisma.user.update({ where: { id: p.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    await signIn(p.username, GOOD).expect(200);
    expect(await ctx.prisma.user.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ failedSignIns: 0, lockedUntil: null });
  });

  it('cannot be out-run by guesses sent at the same moment', async () => {
    const p = await settled();
    await Promise.all(Array.from({ length: 12 }, () => signIn(p.username, 'wrong-password-1')));
    const reasons = (await ctx.prisma.auditLog.findMany({ where: { action: 'SIGN_IN_REFUSED', entityId: p.id } })).map((a) => (a.data as { reason: string }).reason);
    expect(reasons.filter((r) => r === 'wrong password')).toHaveLength(5);
    expect(reasons.filter((r) => r === 'locked')).toHaveLength(7);
  });

  it('says why only once the password is right: disabled, no roles, expired', async () => {
    const p = await person();
    await ctx.prisma.user.update({ where: { id: p.id }, data: { passwordExpiresAt: new Date(Date.now() - 1000) } });
    expect((await signIn(p.username, p.temporary, GOOD).expect(403)).body.code).toBe('PASSWORD_EXPIRED');
    const q = await settled();
    await ctx.prisma.roleAssignment.deleteMany({ where: { userId: q.id } });
    expect((await signIn(q.username, GOOD).expect(403)).body.code).toBe('SSO_NO_ROLES');
    await ctx.prisma.user.update({ where: { id: q.id }, data: { active: false } });
    expect((await signIn(q.username, GOOD).expect(403)).body.code).toBe('SSO_USER_INACTIVE');
    await signIn(q.username, 'wrong-password-1').expect(401);
  });

  it('lets a person change their password, which signs out their other sessions', async () => {
    const p = await settled();
    const other = (await signIn(p.username, GOOD).expect(200)).body.token;
    const change = (body: Record<string, string>) => http().post('/api/v1/auth/password').set(bearer(p.token)).send(body);
    expect((await change({ currentPassword: 'wrong-password-1', newPassword: 'candle-bridge-72' }).expect(422)).body.code).toBe('CURRENT_PASSWORD');
    await change({ newPassword: 'candle-bridge-72' }).expect(422);
    await change({ currentPassword: GOOD, newPassword: 'candle-bridge-72' }).expect(200);
    await http().get('/api/v1/auth/me').set(bearer(p.token)).expect(200);
    await http().get('/api/v1/auth/me').set(bearer(other)).expect(401);
    await signIn(p.username, GOOD).expect(401);
    await signIn(p.username, 'candle-bridge-72').expect(200);
    // a token without a session (seeded, development) sets nobody's password
    await http().post('/api/v1/auth/password').set(as('maker')).send({ newPassword: GOOD }).expect(403);
  });

  it('allows a first password only soon after signing in', async () => {
    const p = await settled();
    await ctx.prisma.user.update({ where: { id: p.id }, data: { passwordHash: null, passwordSetAt: null } });
    const set = () => http().post('/api/v1/auth/password').set(bearer(p.token)).send({ newPassword: GOOD });
    await ctx.prisma.authSession.updateMany({ where: { userId: p.id }, data: { createdAt: new Date(Date.now() - 16 * 60_000) } });
    expect((await set().expect(403)).body.code).toBe('SIGN_IN_AGAIN');
    await ctx.prisma.authSession.updateMany({ where: { userId: p.id }, data: { createdAt: new Date() } });
    await set().expect(200);
    await signIn(p.username, GOOD).expect(200);
  });

  it('checks usernames, and keeps them unique', async () => {
    const p = await settled();
    const add = (username: string) => http().post('/api/v1/access/users').set(as('admin')).send({ email: `x${randomUUID().slice(0, 8)}@hospital.example`, displayName: 'Someone', username });
    expect((await add(p.username).expect(409)).body.message).toBe('That username is taken');
    await add('Has Space').expect(400);
    await add('someone@else.example').expect(400);
  });

  it('can be switched off', async () => {
    const p = await settled();
    process.env.AUTH_PASSWORD_LOGIN = 'false';
    try {
      expect((await http().get('/api/v1/auth/config').expect(200)).body.passwordLogin).toBe(false);
      expect((await signIn(p.username, GOOD).expect(403)).body.code).toBe('PASSWORD_LOGIN_OFF');
      await ask('admin', p.id).expect(409);
    } finally {
      delete process.env.AUTH_PASSWORD_LOGIN;
    }
  });

  it('gives the first administrator, or someone locked out, a password from the server', async () => {
    const email = `first-${randomUUID().slice(0, 8)}@example.org`;
    const a = await createAdmin(ctx.prisma, { email, displayName: 'First Admin', withPassword: true });
    expect((await signIn(email, a.temporaryPassword!).expect(200)).body).toEqual({ passwordChangeRequired: true });
    const token = (await signIn(email, a.temporaryPassword!, GOOD).expect(200)).body.token;
    const r = await resetPassword(ctx.prisma, { email });
    await http().get('/api/v1/auth/me').set(bearer(token)).expect(401);
    await signIn(email, GOOD).expect(401);
    await signIn(email, r.temporaryPassword).expect(200);
    await expect(resetPassword(ctx.prisma, { email: 'nobody@example.org' })).rejects.toThrow(/no FinTrack user/);
  });
});
