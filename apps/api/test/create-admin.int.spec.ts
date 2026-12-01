import request from 'supertest';
import { randomUUID } from 'crypto';
import { createTestApp, TestCtx } from './helpers';
import { createAdmin, CreateAdminRefused } from '../src/cli/create-admin';

describe('create-admin (first administrator of a new install)', () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await createTestApp();
  });
  afterAll(async () => {
    await ctx?.app.close();
  });

  it('creates a system administrator over every company, with an audit trail', async () => {
    const email = `First.Admin+${randomUUID().slice(0, 8)}@Example.org`;
    const u = await createAdmin(ctx.prisma, { email: `  ${email} `, displayName: ' First Admin ' });
    expect(u).toMatchObject({ email: email.toLowerCase(), displayName: 'First Admin', role: 'SYSTEM_ADMIN' });

    const roles = await ctx.prisma.roleAssignment.findMany({ where: { userId: u.id } });
    expect(roles).toEqual([expect.objectContaining({ role: 'SYSTEM_ADMIN', companyId: null, facilityId: null })]);
    const audits = await ctx.prisma.auditLog.findMany({ where: { OR: [{ entityId: u.id }, { entityId: roles[0].id }] }, orderBy: { seq: 'asc' } });
    expect(audits.map((a) => [a.action, a.actorId])).toEqual([
      ['USER_CREATED', 'cli:create-admin'],
      ['ROLE_GRANTED', 'cli:create-admin'],
    ]);

    // the administrator can use the user-management screens with the roles FinTrack gives them
    const token = ctx.token({ id: u.id, roles: [{ role: 'SYSTEM_ADMIN', companyId: null, facilityId: null }] });
    await request(ctx.app.getHttpServer()).get('/api/v1/access/users').set({ Authorization: `Bearer ${token}` }).expect(200);
  });

  it('refuses an email that already has a FinTrack account, and changes nothing', async () => {
    const email = `taken+${randomUUID().slice(0, 8)}@example.org`;
    await createAdmin(ctx.prisma, { email, displayName: 'One' });
    const before = await ctx.prisma.user.count();
    await expect(createAdmin(ctx.prisma, { email: email.toUpperCase(), displayName: 'Two' })).rejects.toThrow(/already exists and is already a system administrator/);
    await expect(createAdmin(ctx.prisma, { email: (await ctx.prisma.user.findUniqueOrThrow({ where: { id: ctx.ref.users.maker.id } })).email, displayName: 'X' })).rejects.toThrow(CreateAdminRefused);
    expect(await ctx.prisma.user.count()).toBe(before);
  });

  it('refuses input that is not an email or has no name', async () => {
    await expect(createAdmin(ctx.prisma, { email: 'not-an-email', displayName: 'X' })).rejects.toThrow(CreateAdminRefused);
    await expect(createAdmin(ctx.prisma, { email: 'ok@example.org', displayName: '  ' })).rejects.toThrow(/display name/);
  });
});
