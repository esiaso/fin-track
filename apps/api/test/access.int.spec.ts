import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';

describe('Users and access administration', () => {
  let ctx: TestCtx;
  const http = () => request(ctx.app.getHttpServer());
  const prevCache = process.env.AUTH_CHECK_CACHE_MS;
  type Who = keyof TestCtx['ref']['users'];
  const as = (who: Who) => ({ Authorization: `Bearer ${ctx.token(ctx.ref.users[who])}` });
  const cid = () => ctx.ref.company.id;
  const newUser = async (name = 'Test Person') =>
    (await http().post('/api/v1/access/users').set(as('admin')).send({ email: `p-${randomUUID().slice(0, 8)}@hospital.example`, displayName: name }).expect(201)).body as { id: string; email: string };
  const ask = (who: Who, body: Record<string, unknown>) => http().post('/api/v1/access/requests').set(as(who)).send({ companyId: cid(), justification: 'New starter', ...body });
  const approve = (who: Who, id: string) => http().post(`/api/v1/access/requests/${id}/approve`).set(as(who)).send({});
  const roles = async (userId: string) => (await ctx.prisma.roleAssignment.findMany({ where: { userId } })).map((r) => r.role).sort();

  beforeAll(async () => {
    process.env.AUTH_CHECK_CACHE_MS = '0';
    ctx = await createTestApp();
  });
  afterAll(async () => {
    if (prevCache === undefined) delete process.env.AUTH_CHECK_CACHE_MS; else process.env.AUTH_CHECK_CACHE_MS = prevCache;
    await ctx?.app.close();
  });

  it('lists users for the access review, to those allowed to read them', async () => {
    const list = (await http().get(`/api/v1/access/users?companyId=${cid()}`).set(as('auditor')).expect(200)).body as { id: string; roles: { role: string }[]; openSessions: number; linked: boolean }[];
    expect(list.find((u) => u.id === ctx.ref.users.maker.id)).toMatchObject({ roles: [{ role: 'ACCOUNTANT' }], openSessions: 0, linked: false });
    await http().get(`/api/v1/access/users?companyId=${cid()}`).set(as('maker')).expect(403);
    const cat = (await http().get('/api/v1/access/roles').set(as('controller')).expect(200)).body;
    expect(cat.roles.map((r: { role: string }) => r.role)).not.toContain('INTEGRATION_CLIENT');
    expect(cat.conflicts.length).toBeGreaterThan(3);
  });

  it('adds a person, and grants a role only when someone else approves it', async () => {
    const p = await newUser('Jane Wanjiku');
    await http().post('/api/v1/access/users').set(as('admin')).send({ email: p.email.toUpperCase(), displayName: 'Again' }).expect(409);
    await http().post('/api/v1/access/users').set(as('controller')).send({ email: 'x@y.example', displayName: 'Nope' }).expect(403); // approvers do not add people

    const r = (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'AP_OFFICER' }).expect(201)).body;
    expect(r).toMatchObject({ status: 'PENDING', conflicts: [] });
    await ask('admin', { userId: p.id, kind: 'GRANT', role: 'AP_OFFICER' }).expect(409); // already waiting
    expect(await roles(p.id)).toEqual([]);
    await approve('admin', r.id).expect(403); // the administrator cannot approve
    const ok = (await approve('controller', r.id).expect(201)).body;
    expect(ok).toMatchObject({ status: 'APPROVED', decidedBy: ctx.ref.users.controller.id });
    const grant = await ctx.prisma.roleAssignment.findFirstOrThrow({ where: { userId: p.id } });
    expect(grant).toMatchObject({ role: 'AP_OFFICER', companyId: cid(), accessRequestId: r.id });
    expect(await ctx.prisma.auditLog.count({ where: { entityId: r.id, action: { in: ['ACCESS_REQUESTED', 'ACCESS_APPROVED'] } } })).toBe(2);
    await approve('controller', r.id).expect(409);
  });

  it('never lets anyone change or decide their own access', async () => {
    await ask('admin', { userId: ctx.ref.users.admin.id, kind: 'GRANT', role: 'AUDITOR' }).expect(403);
    const r = (await ask('admin', { userId: ctx.ref.users.controller.id, kind: 'GRANT', role: 'REPORT_READ' }).expect(422)).body;
    expect(r.code).toBe('VALIDATION'); // not a role
    const forController = (await ask('admin', { userId: ctx.ref.users.controller.id, kind: 'GRANT', role: 'AUDITOR', justification: 'Needs the auditor’s read-only view for the year-end, temporarily' }).expect(201)).body;
    const self = await approve('controller', forController.id).expect(403);
    expect(self.body.code).toBe('SOD_VIOLATION');
    await http().post(`/api/v1/access/requests/${forController.id}/cancel`).set(as('controller')).expect(403); // only the requester cancels
    await http().post(`/api/v1/access/requests/${forController.id}/cancel`).set(as('admin')).expect(201);
  });

  it('asks for a reason when a grant breaks separation of duties, and re-checks at approval', async () => {
    const p = await newUser();
    await approve('controller', (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'AP_OFFICER' }).expect(201)).body.id).expect(201);
    const short = await ask('admin', { userId: p.id, kind: 'GRANT', role: 'TREASURY_OFFICER' }).expect(422);
    expect(short.body.code).toBe('SOD_CONFLICT');
    expect(short.body.details.conflicts[0]).toMatchObject({ roles: ['AP_OFFICER', 'TREASURY_OFFICER'] });
    const r = (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'TREASURY_OFFICER', justification: 'Covering treasury in December while the officer is on leave' }).expect(201)).body;
    expect(r.conflicts).toHaveLength(1);
    await approve('controller', r.id).expect(201);
    expect(await roles(p.id)).toEqual(['AP_OFFICER', 'TREASURY_OFFICER']);

    // two grants that are fine on their own but conflict together: the second approval is refused as stale
    const q = await newUser();
    const chief = (await ask('admin', { userId: q.id, kind: 'GRANT', role: 'CHIEF_ACCOUNTANT' }).expect(201)).body;
    const acct = (await ask('admin', { userId: q.id, kind: 'GRANT', role: 'ACCOUNTANT' }).expect(201)).body;
    await approve('controller', chief.id).expect(201);
    expect((await approve('controller', acct.id).expect(409)).body.code).toBe('STALE_REQUEST');
    await http().post(`/api/v1/access/requests/${acct.id}/reject`).set(as('controller')).send({ note: 'Conflicts with chief accountant' }).expect(201);
  });

  it('keeps grants within the administrator’s own scope', async () => {
    const p = await newUser();
    const all = await http().post('/api/v1/access/requests').set(as('admin')).send({ userId: p.id, kind: 'GRANT', role: 'AUDITOR', justification: 'Group-wide audit' }).expect(403); // no companyId: every company
    expect(all.body.message).toMatch(/every company/);
    await ask('admin', { userId: p.id, kind: 'GRANT', role: 'AUDITOR', facilityId: randomUUID() }).expect(422);
    const ksm = (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'ACCOUNTANT', facilityId: ctx.ref.facilities.ksm.id }).expect(201)).body;
    await approve('controller', ksm.id).expect(201);
    expect(await ctx.prisma.roleAssignment.findFirstOrThrow({ where: { userId: p.id } })).toMatchObject({ facilityId: ctx.ref.facilities.ksm.id });
  });

  it('removes a role on approval and ends the person’s sessions', async () => {
    const p = await newUser();
    await approve('controller', (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'AR_OFFICER' }).expect(201)).body.id).expect(201);
    await ctx.prisma.authSession.create({ data: { userId: p.id, expiresAt: new Date(Date.now() + 3600_000) } });
    await ask('admin', { userId: p.id, kind: 'REVOKE', role: 'AP_OFFICER' }).expect(404); // not held
    const r = (await ask('admin', { userId: p.id, kind: 'REVOKE', role: 'AR_OFFICER', justification: 'Moved to the claims team' }).expect(201)).body;
    await approve('controller', r.id).expect(201);
    expect(await roles(p.id)).toEqual([]);
    expect(await ctx.prisma.authSession.count({ where: { userId: p.id, revokedAt: null } })).toBe(0);
  });

  it('disables a person at once, and needs approval to enable them again', async () => {
    const p = await newUser();
    await approve('controller', (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'CLAIMS_OFFICER' }).expect(201)).body.id).expect(201);
    const token = ctx.token({ id: p.id, roles: [{ role: 'CLAIMS_OFFICER', companyId: cid(), facilityId: null }] });
    await http().get('/api/v1/auth/me').set({ Authorization: `Bearer ${token}` }).expect(200);
    const pending = (await ask('admin', { userId: p.id, kind: 'GRANT', role: 'DEBT_OFFICER' }).expect(201)).body;

    await http().post(`/api/v1/access/users/${ctx.ref.users.admin.id}/disable`).set(as('admin')).send({ reason: 'Testing' }).expect(403); // not yourself
    const off = (await http().post(`/api/v1/access/users/${p.id}/disable`).set(as('admin')).send({ reason: 'Left the organisation' }).expect(201)).body;
    expect(off).toMatchObject({ active: false, disabledReason: 'Left the organisation' });
    await http().get('/api/v1/auth/me').set({ Authorization: `Bearer ${token}` }).expect(401);
    expect((await ctx.prisma.accessRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe('CANCELLED');
    await ask('admin', { userId: p.id, kind: 'GRANT', role: 'DEBT_OFFICER' }).expect(409); // disabled

    const en = (await http().post('/api/v1/access/requests').set(as('admin')).send({ userId: p.id, kind: 'ENABLE', justification: 'Rehired on contract' }).expect(201)).body;
    expect(en).toMatchObject({ role: null, companyId: null });
    await approve('controller', en.id).expect(201);
    await http().get('/api/v1/auth/me').set({ Authorization: `Bearer ${token}` }).expect(200);
  });

  it('never leaves the system without someone who can manage and approve access for every company', async () => {
    // Only this suite creates all-company administrators; earlier runs' are set aside first.
    await ctx.prisma.user.updateMany({ where: { active: true, roles: { some: { companyId: null, role: { in: ['SYSTEM_ADMIN', 'FINANCE_CONTROLLER'] } } } }, data: { active: false } });
    const admin = await ctx.prisma.user.create({ data: { email: `root-${randomUUID().slice(0, 8)}@hospital.example`, displayName: 'Group Admin', roles: { create: { role: 'SYSTEM_ADMIN' } } } });
    const fc = await ctx.prisma.user.create({ data: { email: `gfc-${randomUUID().slice(0, 8)}@hospital.example`, displayName: 'Group Controller', roles: { create: { role: 'FINANCE_CONTROLLER' } } } });
    const tok = (id: string, role: string) => ({ Authorization: `Bearer ${ctx.token({ id, roles: [{ role, companyId: null, facilityId: null }] })}` });
    try {
      const r = await http().post(`/api/v1/access/users/${fc.id}/disable`).set(tok(admin.id, 'SYSTEM_ADMIN')).send({ reason: 'Leaving' }).expect(409);
      expect(r.body.code).toBe('LAST_ADMINISTRATOR');
      // an all-company grant needs all-company administrators on both sides
      const p = await newUser();
      const g = (await http().post('/api/v1/access/requests').set(tok(admin.id, 'SYSTEM_ADMIN')).send({ userId: p.id, kind: 'GRANT', role: 'FINANCE_CONTROLLER', justification: 'Second group approver' }).expect(201)).body;
      await approve('controller', g.id).expect(403); // company-scoped approver
      await http().post(`/api/v1/access/requests/${g.id}/approve`).set(tok(fc.id, 'FINANCE_CONTROLLER')).send({}).expect(201);
      // now there is a second approver over every company, so the first can leave
      await http().post(`/api/v1/access/users/${fc.id}/disable`).set(tok(admin.id, 'SYSTEM_ADMIN')).send({ reason: 'Leaving' }).expect(201);
      await ctx.prisma.user.update({ where: { id: p.id }, data: { active: false } });
    } finally {
      await ctx.prisma.user.updateMany({ where: { id: { in: [admin.id, fc.id] } }, data: { active: false } });
    }
  });
});
