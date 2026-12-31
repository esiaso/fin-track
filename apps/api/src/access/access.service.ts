import { Injectable } from '@nestjs/common';
import { AccessRequest, Prisma } from '@prisma/client';
import { ACCESS_KEEPERS, Conflict, GRANTABLE_ROLES, Permission, Role, ROLE_LABEL, ROLE_PERMISSIONS, SOD_CONFLICTS, sodConflicts } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError, Forbidden, NotFound, isUniqueViolation } from '../common/errors';
import { AuthUser } from '../auth/auth.types';
import { hasScopedPermission } from '../auth/scope';
import { issueTemporaryPassword, passwordLoginAllowed } from '../auth/passwords.service';
import { SessionsService } from '../auth/sessions.service';

export interface RequestInput { userId: string; kind: 'GRANT' | 'REVOKE' | 'ENABLE' | 'PASSWORD'; role?: string; companyId?: string | null; facilityId?: string | null; justification: string }

const unscoped = (u: AuthUser, p: Permission) => u.roles.some((g) => !g.companyId && !g.facilityId && (ROLE_PERMISSIONS[g.role as Role] ?? []).includes(p));
/** Whether `u` holds `p` over the whole of `companyId` (null = every company). */
const covers = (u: AuthUser, p: Permission, companyId: string | null | undefined) => (companyId ? hasScopedPermission(u, p, companyId) : unscoped(u, p));
const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? null) === (b ?? null);
/** Changes to the account as a whole rather than to one role. */
const wholeAccount = (kind: string) => kind === 'ENABLE' || kind === 'PASSWORD';
const userView = { id: true, email: true, username: true, displayName: true, passwordSetAt: true, passwordExpiresAt: true, active: true, createdAt: true, lastSignInAt: true, externalSubject: true, disabledAt: true, disabledReason: true } as const;

/**
 * Users and their access (A-ACC-01..06). People are added by an administrator; every role grant, removal and
 * re-enabling is requested by one person and approved by another, never for themselves. Disabling is immediate.
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
  ) {}

  /** Role catalogue for the screens: labels, permissions and the conflict rules. */
  catalogue() {
    return {
      roles: GRANTABLE_ROLES.map((r) => ({ role: r, label: ROLE_LABEL[r], permissions: ROLE_PERMISSIONS[r] })),
      conflicts: SOD_CONFLICTS.map((c) => ({ roles: c.roles, reason: c.reason })),
    };
  }

  async listUsers(actor: AuthUser, q: { companyId?: string; search?: string; status?: 'active' | 'disabled' }) {
    if (q.companyId && !covers(actor, Permission.USER_READ, q.companyId)) throw Forbidden('No user:read access for that company');
    const all = unscoped(actor, Permission.USER_READ);
    const readable = all ? null : [...new Set(actor.roles.filter((g) => g.companyId && (ROLE_PERMISSIONS[g.role as Role] ?? []).includes(Permission.USER_READ)).map((g) => g.companyId!))];
    const companyFilter = q.companyId ? [q.companyId] : readable;
    const where: Prisma.UserWhereInput = {
      ...(q.status ? { active: q.status === 'active' } : {}),
      ...(q.search ? { OR: [{ email: { contains: q.search, mode: 'insensitive' } }, { displayName: { contains: q.search, mode: 'insensitive' } }] } : {}),
      ...(companyFilter ? { roles: { some: { OR: [{ companyId: { in: companyFilter } }, { companyId: null }] } } } : {}),
    };
    const users = await this.prisma.user.findMany({ where, select: { ...userView, roles: true }, orderBy: { displayName: 'asc' }, take: 1000 });
    const ids = users.map((u) => u.id);
    const [sessions, pending] = await Promise.all([
      this.prisma.authSession.groupBy({ by: ['userId'], where: { userId: { in: ids }, revokedAt: null, expiresAt: { gt: new Date() } }, _count: { _all: true } }),
      this.prisma.accessRequest.groupBy({ by: ['userId'], where: { userId: { in: ids }, status: 'PENDING' }, _count: { _all: true } }),
    ]);
    const open = new Map(sessions.map((s) => [s.userId, s._count._all]));
    const waiting = new Map(pending.map((s) => [s.userId, s._count._all]));
    return users.map(({ externalSubject, roles, ...u }) => ({
      ...u,
      linked: !!externalSubject,
      roles: roles.map((r) => ({ id: r.id, role: r.role, companyId: r.companyId, facilityId: r.facilityId, grantedAt: r.grantedAt })),
      openSessions: open.get(u.id) ?? 0,
      pendingRequests: waiting.get(u.id) ?? 0,
    }));
  }

  async getUser(actor: AuthUser, id: string) {
    const u = await this.prisma.user.findUnique({ where: { id }, select: { ...userView, roles: true } });
    if (!u) throw NotFound('User', id);
    this.assertCanRead(actor, u.roles);
    const [requests, sessions] = await Promise.all([
      this.prisma.accessRequest.findMany({ where: { userId: id }, orderBy: { requestedAt: 'desc' }, take: 50 }),
      this.prisma.authSession.findMany({ where: { userId: id }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, createdAt: true, expiresAt: true, revokedAt: true, revokedReason: true } }),
    ]);
    const { externalSubject, roles, ...rest } = u;
    return { ...rest, linked: !!externalSubject, roles: roles.map((r) => ({ id: r.id, role: r.role, companyId: r.companyId, facilityId: r.facilityId, grantedAt: r.grantedAt, accessRequestId: r.accessRequestId })), requests: await this.withNames(requests), sessions };
  }

  async createUser(actor: AuthUser, input: { email: string; displayName: string; username?: string }) {
    const email = input.email.trim().toLowerCase();
    try {
      return await this.prisma.tx(async (tx) => {
        const u = await tx.user.create({ data: { email, displayName: input.displayName.trim(), username: input.username || null }, select: userView });
        await this.audit.record(tx, { actorId: actor.id, action: 'USER_CREATED', entityType: 'user', entityId: u.id, data: { email, username: u.username } });
        return { ...u, externalSubject: undefined, linked: false };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw await this.duplicate(email);
      throw e;
    }
  }

  async updateUser(actor: AuthUser, id: string, input: { email?: string; displayName?: string; username?: string }) {
    const before = await this.prisma.user.findUnique({ where: { id }, include: { roles: true } });
    if (!before) throw NotFound('User', id);
    this.assertCanManage(actor, before.roles);
    const data = { ...(input.email ? { email: input.email.trim().toLowerCase() } : {}), ...(input.displayName ? { displayName: input.displayName.trim() } : {}), ...(input.username !== undefined ? { username: input.username || null } : {}) };
    try {
      return await this.prisma.tx(async (tx) => {
        const u = await tx.user.update({ where: { id }, data, select: userView });
        await this.audit.record(tx, { actorId: actor.id, action: 'USER_UPDATED', entityType: 'user', entityId: id, data: { before: { email: before.email, displayName: before.displayName, username: before.username }, after: data } });
        return u;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw await this.duplicate(data.email, id);
      throw e;
    }
  }

  /** Immediate: the user's sessions end and every token they hold stops working. */
  async disable(actor: AuthUser, id: string, reason: string) {
    if (id === actor.id) throw Forbidden('You cannot disable yourself');
    const u = await this.prisma.user.findUnique({ where: { id }, include: { roles: true } });
    if (!u) throw NotFound('User', id);
    this.assertCanManage(actor, u.roles);
    if (!u.active) throw new DomainError('INVALID_STATUS', 'The user is already disabled', 409);
    await this.prisma.tx(async (tx) => {
      await this.assertKeepers(tx, { userId: id });
      await tx.user.update({ where: { id }, data: { active: false, disabledAt: new Date(), disabledReason: reason } });
      await tx.accessRequest.updateMany({ where: { userId: id, status: 'PENDING', kind: { in: ['GRANT', 'PASSWORD'] } }, data: { status: 'CANCELLED', decidedAt: new Date(), decisionNote: 'User disabled' } });
      await this.audit.record(tx, { actorId: actor.id, action: 'USER_DISABLED', entityType: 'user', entityId: id, data: { reason } });
    });
    await this.sessions.revokeAll(actor, id, `User disabled: ${reason}`);
    return this.getUser(actor, id);
  }

  /** Forgets the SynergyOne identity, e.g. when the person's account was re-created; the next sign-in links again by email. */
  async unlink(actor: AuthUser, id: string, reason: string) {
    const u = await this.prisma.user.findUnique({ where: { id }, include: { roles: true } });
    if (!u) throw NotFound('User', id);
    this.assertCanManage(actor, u.roles);
    if (!u.externalSubject) throw new DomainError('INVALID_STATUS', 'The user is not linked to a SynergyOne identity', 409);
    await this.prisma.tx(async (tx) => {
      await tx.user.update({ where: { id }, data: { externalSubject: null } });
      await this.audit.record(tx, { actorId: actor.id, action: 'USER_UNLINKED', entityType: 'user', entityId: id, data: { reason } });
    });
    await this.sessions.revokeAll(actor, id, `Identity unlinked: ${reason}`);
    return this.getUser(actor, id);
  }

  // ── requests ──

  async request(actor: AuthUser, input: RequestInput) {
    if (input.userId === actor.id) throw Forbidden('You cannot request a change to your own access');
    const target = await this.prisma.user.findUnique({ where: { id: input.userId }, include: { roles: true } });
    if (!target) throw NotFound('User', input.userId);
    const companyId = wholeAccount(input.kind) ? null : input.companyId ?? null;
    const facilityId = wholeAccount(input.kind) ? null : input.facilityId ?? null;
    let conflicts: Conflict[] = [];

    if (input.kind === 'ENABLE') {
      this.assertCanManage(actor, target.roles);
      if (target.active) throw new DomainError('INVALID_STATUS', 'The user is already active', 409);
    } else if (input.kind === 'PASSWORD') {
      if (!target.roles.length) throw new DomainError('INVALID_STATUS', 'This person has no role yet. Have a role approved first, then ask for the password.', 409);
      this.assertCanManage(actor, target.roles);
      if (!passwordLoginAllowed()) throw new DomainError('PASSWORD_LOGIN_OFF', 'Password sign-in is switched off on this server', 409);
      if (!target.active) throw new DomainError('INVALID_STATUS', 'The user is disabled; ask for them to be enabled first', 409);
    } else {
      if (!input.role || !(GRANTABLE_ROLES as string[]).includes(input.role)) throw new DomainError('VALIDATION', `Unknown or ungrantable role ${input.role}`, 422);
      if (!covers(actor, Permission.USER_MANAGE, companyId)) throw Forbidden(companyId ? 'No user:manage access for that company' : 'Only an administrator over every company can request access to every company');
      await this.assertScopeExists(companyId, facilityId);
      const existing = target.roles.find((r) => r.role === input.role && same(r.companyId, companyId) && same(r.facilityId, facilityId));
      if (input.kind === 'GRANT') {
        if (!target.active) throw new DomainError('INVALID_STATUS', 'The user is disabled; ask for them to be enabled first', 409);
        if (existing) throw new DomainError('DUPLICATE', 'The user already has this role with this scope', 409);
        conflicts = sodConflicts(target.roles, { role: input.role, companyId, facilityId });
        if (conflicts.length && input.justification.trim().length < 20)
          throw new DomainError('SOD_CONFLICT', `This grant conflicts with roles the user holds (${conflicts.map((c) => `${c.roles.join(' + ')}: ${c.reason}`).join('; ')}). Explain why it is needed in at least 20 characters.`, 422, { conflicts });
      } else if (!existing) throw new DomainError('NOT_FOUND', 'The user does not hold this role with this scope', 404);
    }

    try {
      return await this.prisma.tx(async (tx) => {
        const r = await tx.accessRequest.create({
          data: { userId: input.userId, kind: input.kind, role: wholeAccount(input.kind) ? null : input.role!, companyId, facilityId, justification: input.justification.trim(), conflicts: conflicts as unknown as Prisma.InputJsonValue, requestedBy: actor.id },
        });
        await this.audit.record(tx, { actorId: actor.id, action: 'ACCESS_REQUESTED', entityType: 'access_request', entityId: r.id, companyId, data: { userId: r.userId, kind: r.kind, role: r.role, facilityId, conflicts: conflicts.length } });
        return r;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'The same change is already waiting for approval', 409);
      throw e;
    }
  }

  async listRequests(actor: AuthUser, q: { status?: string; userId?: string }) {
    const rows = await this.prisma.accessRequest.findMany({
      where: { ...(q.status ? { status: q.status as AccessRequest['status'] } : {}), ...(q.userId ? { userId: q.userId } : {}) },
      orderBy: { requestedAt: 'desc' },
      take: 500,
    });
    const visible = rows.filter((r) => covers(actor, Permission.USER_READ, r.companyId) || (r.companyId === null && actor.roles.some((g) => (ROLE_PERMISSIONS[g.role as Role] ?? []).includes(Permission.USER_READ)) && wholeAccount(r.kind)));
    return this.withNames(visible);
  }

  /** Approving a password request returns the temporary password, once: only its hash is kept. */
  async approve(actor: AuthUser, id: string, note?: string) {
    const out = await this.prisma.tx(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM access_requests WHERE id = ${id}::uuid FOR UPDATE`;
      const r = await tx.accessRequest.findUnique({ where: { id } });
      if (!r) throw NotFound('Access request', id);
      if (r.status !== 'PENDING') throw new DomainError('INVALID_STATUS', `The request is ${r.status}`, 409);
      if (r.requestedBy === actor.id) throw new DomainError('SOD_VIOLATION', 'Maker-checker: the person who asked for a change cannot approve it', 403);
      if (r.userId === actor.id) throw new DomainError('SOD_VIOLATION', 'You cannot approve a change to your own access', 403);
      const target = await tx.user.findUniqueOrThrow({ where: { id: r.userId }, include: { roles: true } });
      this.assertCanDecide(actor, r, target.roles);
      let endSessions: string | null = null;
      let temporary: { password: string; expiresAt: Date } | null = null;
      let conflicts = r.conflicts as unknown as Conflict[];

      if (r.kind === 'ENABLE') {
        if (target.active) throw new DomainError('INVALID_STATUS', 'The user is already active', 409);
        await tx.user.update({ where: { id: target.id }, data: { active: true } });
      } else if (r.kind === 'PASSWORD') {
        if (!target.active) throw new DomainError('INVALID_STATUS', 'The user is disabled', 409);
        temporary = await issueTemporaryPassword(tx, target.id);
        endSessions = 'Password reset';
      } else if (r.kind === 'GRANT') {
        if (!target.active) throw new DomainError('INVALID_STATUS', 'The user is disabled', 409);
        // Conflicts are worked out again: the user's roles may have changed since the request.
        conflicts = sodConflicts(target.roles, { role: r.role!, companyId: r.companyId, facilityId: r.facilityId });
        const known = new Set((r.conflicts as unknown as Conflict[]).map((c) => c.roles.slice().sort().join('+')));
        if (conflicts.some((c) => !known.has(c.roles.slice().sort().join('+')))) throw new DomainError('STALE_REQUEST', 'The user’s roles changed since this was requested and the grant now creates a new conflict. Reject it and ask again.', 409, { conflicts });
        try {
          await tx.roleAssignment.create({ data: { userId: target.id, role: r.role!, companyId: r.companyId, facilityId: r.facilityId, accessRequestId: r.id } });
        } catch (e) {
          if (isUniqueViolation(e)) throw new DomainError('DUPLICATE', 'The user already has this role with this scope', 409);
          throw e;
        }
      } else {
        const grant = target.roles.find((g) => g.role === r.role && same(g.companyId, r.companyId) && same(g.facilityId, r.facilityId));
        if (!grant) throw new DomainError('NOT_FOUND', 'The user no longer holds this role', 404);
        await this.assertKeepers(tx, { grantId: grant.id });
        await tx.roleAssignment.delete({ where: { id: grant.id } });
        endSessions = 'Role removed';
      }
      const done = await tx.accessRequest.update({ where: { id }, data: { status: 'APPROVED', decidedBy: actor.id, decidedAt: new Date(), decisionNote: note ?? null } });
      await this.audit.record(tx, { actorId: actor.id, action: 'ACCESS_APPROVED', entityType: 'access_request', entityId: id, companyId: r.companyId, data: { userId: r.userId, kind: r.kind, role: r.role, facilityId: r.facilityId, conflicts: conflicts.length, note: note ?? null } });
      return { done, endSessions, temporary };
    });
    // Removing a role or resetting a password takes effect at once: the user signs in again with what they have left.
    if (out.endSessions) await this.sessions.revokeAll(actor, out.done.userId, out.endSessions);
    return { ...out.done, ...(out.temporary ? { temporaryPassword: out.temporary.password, temporaryPasswordExpiresAt: out.temporary.expiresAt } : {}) };
  }

  async reject(actor: AuthUser, id: string, note: string) {
    return this.prisma.tx(async (tx) => {
      const r = await tx.accessRequest.findUnique({ where: { id } });
      if (!r) throw NotFound('Access request', id);
      if (r.status !== 'PENDING') throw new DomainError('INVALID_STATUS', `The request is ${r.status}`, 409);
      if (r.requestedBy === actor.id) throw new DomainError('SOD_VIOLATION', 'Cancel your own request instead of rejecting it', 403);
      if (r.userId === actor.id) throw new DomainError('SOD_VIOLATION', 'You cannot decide a change to your own access', 403);
      this.assertCanDecide(actor, r, (await tx.roleAssignment.findMany({ where: { userId: r.userId } })));
      const out = await tx.accessRequest.update({ where: { id }, data: { status: 'REJECTED', decidedBy: actor.id, decidedAt: new Date(), decisionNote: note } });
      await this.audit.record(tx, { actorId: actor.id, action: 'ACCESS_REJECTED', entityType: 'access_request', entityId: id, companyId: r.companyId, data: { note } });
      return out;
    });
  }

  async cancel(actor: AuthUser, id: string) {
    return this.prisma.tx(async (tx) => {
      const r = await tx.accessRequest.findUnique({ where: { id } });
      if (!r) throw NotFound('Access request', id);
      if (r.requestedBy !== actor.id) throw Forbidden('Only the person who asked can cancel a request');
      if (r.status !== 'PENDING') throw new DomainError('INVALID_STATUS', `The request is ${r.status}`, 409);
      const out = await tx.accessRequest.update({ where: { id }, data: { status: 'CANCELLED', decidedAt: new Date(), decisionNote: 'Cancelled by the requester' } });
      await this.audit.record(tx, { actorId: actor.id, action: 'ACCESS_CANCELLED', entityType: 'access_request', entityId: id, companyId: r.companyId });
      return out;
    });
  }

  // ── helpers ──

  /**
   * Access must stay administrable: if someone active can manage (or approve) access over every company now,
   * someone must still be able to afterwards (A-ACC-05).
   */
  private async assertKeepers(tx: Tx, change: { userId?: string; grantId?: string }) {
    const grants = await tx.roleAssignment.findMany({ where: { companyId: null, facilityId: null, user: { active: true } }, select: { id: true, userId: true, role: true } });
    for (const perm of ACCESS_KEEPERS) {
      const holders = grants.filter((g) => (ROLE_PERMISSIONS[g.role as Role] ?? []).includes(perm));
      const after = holders.filter((g) => g.userId !== change.userId && g.id !== change.grantId);
      if (holders.length && !new Set(after.map((g) => g.userId)).size)
        throw new DomainError('LAST_ADMINISTRATOR', `This would leave nobody able to ${perm === Permission.USER_MANAGE ? 'manage' : 'approve'} access for every company. Grant the role to someone else first.`, 409);
    }
  }

  private async duplicate(email?: string, exceptId?: string) {
    const byEmail = email && (await this.prisma.user.findFirst({ where: { email, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } }));
    return new DomainError('DUPLICATE', byEmail ? `A user with email ${email} already exists` : 'That username is taken', 409);
  }

  private async assertScopeExists(companyId: string | null, facilityId: string | null) {
    if (facilityId && !companyId) throw new DomainError('VALIDATION', 'A facility grant must name its company', 422);
    if (companyId && !(await this.prisma.company.findUnique({ where: { id: companyId }, select: { id: true } }))) throw NotFound('Company', companyId);
    if (facilityId && !(await this.prisma.facility.findFirst({ where: { id: facilityId, companyId: companyId! }, select: { id: true } }))) throw new DomainError('VALIDATION', 'The facility does not belong to that company', 422);
  }

  /** Grants and removals need user:approve over their company; re-enabling and password resets, over every company the person has access to. */
  private assertCanDecide(actor: AuthUser, r: { kind: string; companyId: string | null }, grants: { companyId: string | null }[]) {
    if (!wholeAccount(r.kind)) {
      if (!covers(actor, Permission.USER_APPROVE, r.companyId)) throw Forbidden(r.companyId ? 'No user:approve access for that company' : 'Only an approver over every company can approve this change');
      return;
    }
    if (unscoped(actor, Permission.USER_APPROVE)) return;
    if (!grants.length || grants.some((g) => !g.companyId || !hasScopedPermission(actor, Permission.USER_APPROVE, g.companyId))) throw Forbidden('No user:approve access over all of this user’s companies');
  }

  private assertCanRead(actor: AuthUser, grants: { companyId: string | null }[]) {
    if (unscoped(actor, Permission.USER_READ)) return;
    if (!grants.some((g) => g.companyId && hasScopedPermission(actor, Permission.USER_READ, g.companyId))) throw Forbidden('No user:read access for this user');
  }

  /** Managing a person (disable, rename, enable) needs user:manage over every company they have access to. */
  private assertCanManage(actor: AuthUser, grants: { companyId: string | null }[]) {
    if (unscoped(actor, Permission.USER_MANAGE)) return;
    if (!grants.length || grants.some((g) => !g.companyId || !hasScopedPermission(actor, Permission.USER_MANAGE, g.companyId))) throw Forbidden('No user:manage access over all of this user’s companies');
  }

  private async withNames<T extends { userId: string; requestedBy: string; decidedBy: string | null }>(rows: T[]) {
    const ids = [...new Set(rows.flatMap((r) => [r.userId, r.requestedBy, r.decidedBy].filter(Boolean) as string[]))];
    const people = new Map((await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, email: true } })).map((p) => [p.id, p]));
    return rows.map((r) => ({ ...r, user: people.get(r.userId) ?? null, requester: people.get(r.requestedBy) ?? null, decider: r.decidedBy ? people.get(r.decidedBy) ?? null : null }));
  }
}
