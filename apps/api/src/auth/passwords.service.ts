import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { passwordProblems } from '@fintrack/shared';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { AuthUser } from './auth.types';
import { hashPassword, temporaryPassword, verifyPassword } from './password';
import { ClientInfo, SessionsService } from './sessions.service';

export const MAX_FAILED = 5;
export const LOCK_MINUTES = 15;
export const TEMPORARY_HOURS = 72;
/** Choosing a first password needs a sign-in this recent, so an unattended screen cannot be turned into a login. */
const FRESH_SIGN_IN_MS = 15 * 60_000;

/** On unless AUTH_PASSWORD_LOGIN=false (single sign-on only). */
export const passwordLoginAllowed = (env: NodeJS.ProcessEnv = process.env) => env.AUTH_PASSWORD_LOGIN !== 'false';

/** One answer for every failure, so it never says which usernames exist or are locked. */
const refused = () => new DomainError('SIGN_IN_FAILED', `The username or password is not right. After ${MAX_FAILED} wrong attempts an account waits ${LOCK_MINUTES} minutes.`, 401);

/** Stores a temporary password and returns it, the only time it can be read. Used on approval and by the server commands. */
export async function issueTemporaryPassword(tx: Tx, userId: string) {
  const password = temporaryPassword();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TEMPORARY_HOURS * 3_600_000);
  await tx.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password), passwordSetAt: now, passwordExpiresAt: expiresAt, failedSignIns: 0, lockedUntil: null } });
  return { password, expiresAt };
}

/** Username and password sign-in (A-PWD-01..06), next to SynergyOne single sign-on. */
@Injectable()
export class PasswordsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sessions: SessionsService,
  ) {}

  async signIn(input: { username: string; password: string; newPassword?: string }, client: ClientInfo) {
    if (!passwordLoginAllowed()) throw new DomainError('PASSWORD_LOGIN_OFF', 'Password sign-in is switched off. Use SynergyOne ID.', 403);
    const name = input.username.trim().toLowerCase();
    const user = await this.prisma.user.findFirst({ where: name.includes('@') ? { email: { equals: name, mode: 'insensitive' } } : { username: name }, include: { roles: true } });
    const known = user?.passwordHash ? user : null;
    const open = known ? await this.takeAttempt(known.id) : false;
    const ok = await verifyPassword(open ? known!.passwordHash : null, input.password);
    if (!known || !open || !ok) {
      const reason = !user ? 'unknown username' : !known ? 'no password set' : !open ? 'locked' : 'wrong password';
      await this.recordRefusal(user?.id ?? null, createHash('sha256').update(name).digest('hex').slice(0, 32), reason);
      throw refused();
    }
    await this.clearAttempts(known.id);

    // The password was right, so from here on the answer can be specific.
    const refuse = async (code: string, message: string, reason: string) => {
      await this.recordRefusal(known.id, known.id, reason);
      return new DomainError(code, message, 403);
    };
    if (!known.active) throw await refuse('SSO_USER_INACTIVE', 'Your FinTrack account is disabled.', 'inactive');
    if (!known.roles.length) throw await refuse('SSO_NO_ROLES', 'You have no FinTrack roles yet. Ask the finance systems administrator to grant one.', 'no roles');
    const temporary = known.passwordExpiresAt;
    if (temporary && temporary < new Date()) throw await refuse('PASSWORD_EXPIRED', 'That temporary password has expired. Ask the finance systems administrator for a new one.', 'temporary password expired');
    if (temporary && !input.newPassword) return { passwordChangeRequired: true as const };

    const fresh = temporary ? await this.prepare(input.newPassword!, known, input.password) : null;
    return this.prisma.tx(async (tx) => {
      if (fresh) await this.replace(tx, known.id, known.passwordHash, fresh);
      return this.sessions.open(tx, known, client, 'PASSWORD', fresh ? { passwordChanged: true } : {});
    });
  }

  /** The signed-in person chooses a password: replacing theirs, or their first after signing in with SynergyOne. */
  async change(actor: AuthUser, input: { currentPassword?: string; newPassword: string }) {
    if (!passwordLoginAllowed()) throw new DomainError('PASSWORD_LOGIN_OFF', 'Password sign-in is switched off. Use SynergyOne ID.', 403);
    const session = actor.sessionId ? await this.prisma.authSession.findUnique({ where: { id: actor.sessionId }, include: { user: true } }) : null;
    if (!session) throw new DomainError('SESSION_REQUIRED', 'Sign in with SynergyOne ID or your password first.', 403);
    const user = session.user;
    if (user.passwordHash) {
      const open = await this.takeAttempt(user.id);
      if (!(await verifyPassword(open ? user.passwordHash : null, input.currentPassword ?? ''))) {
        await this.recordRefusal(user.id, user.id, open ? 'wrong current password' : 'locked');
        // 422, not 401: the session itself is still good.
        throw new DomainError('CURRENT_PASSWORD', `Your current password is not right. After ${MAX_FAILED} wrong attempts it waits ${LOCK_MINUTES} minutes.`, 422);
      }
      await this.clearAttempts(user.id);
    } else if (Date.now() - session.createdAt.getTime() > FRESH_SIGN_IN_MS) {
      throw new DomainError('SIGN_IN_AGAIN', 'To set your first password, sign out, sign in again with SynergyOne ID and come back here within 15 minutes.', 403);
    }
    const hash = await this.prepare(input.newPassword, user, user.passwordHash ? input.currentPassword : undefined);
    await this.prisma.tx(async (tx) => {
      await this.replace(tx, user.id, user.passwordHash, hash);
      // Whoever else was signed in as this person is signed out.
      const ended = await tx.authSession.updateMany({ where: { userId: user.id, revokedAt: null, id: { not: session.id }, expiresAt: { gt: new Date() } }, data: { revokedAt: new Date(), revokedReason: 'Password changed' } });
      await this.audit.record(tx, { actorId: user.id, action: 'PASSWORD_CHANGED', entityType: 'user', entityId: user.id, data: { first: !user.passwordHash, sessionsEnded: ended.count } });
    });
    this.sessions.forget();
    return { changed: true };
  }

  /**
   * Counts the attempt before checking it, in one statement, so guesses sent at the same moment cannot get past the
   * limit. False while the account is locked.
   */
  private async takeAttempt(userId: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE users SET
        failed_sign_ins = CASE WHEN locked_until IS NULL THEN failed_sign_ins + 1 ELSE 1 END,
        locked_until = CASE WHEN locked_until IS NULL AND failed_sign_ins + 1 >= ${MAX_FAILED}::int THEN now() + make_interval(mins => ${LOCK_MINUTES}::int) END
      WHERE id = ${userId}::uuid AND (locked_until IS NULL OR locked_until <= now())
      RETURNING id`;
    return rows.length > 0;
  }

  private clearAttempts(userId: string) {
    return this.prisma.user.update({ where: { id: userId }, data: { failedSignIns: 0, lockedUntil: null } });
  }

  private async prepare(next: string, user: { email: string; username: string | null; displayName: string }, current?: string): Promise<string> {
    const problems = passwordProblems(next, user);
    if (current !== undefined && next === current) problems.push('Choose a password that is different from the current one.');
    if (problems.length) throw new DomainError('PASSWORD_POLICY', problems.join(' '), 422, { problems });
    return hashPassword(next);
  }

  /** Only if the password is still the one that was checked: a reset or change in the meantime wins. */
  private async replace(tx: Tx, userId: string, checked: string | null, hash: string) {
    const n = await tx.user.updateMany({ where: { id: userId, passwordHash: checked }, data: { passwordHash: hash, passwordSetAt: new Date(), passwordExpiresAt: null } });
    if (!n.count) throw new DomainError('PASSWORD_CHANGED', 'Your password was changed in the meantime. Sign in again.', 409);
  }

  private recordRefusal(actorId: string | null, entityId: string, reason: string) {
    return this.prisma.tx((tx) => this.audit.record(tx, { actorId, action: 'SIGN_IN_REFUSED', entityType: 'auth_session', entityId: actorId ?? entityId, data: { reason, method: 'PASSWORD' } }));
  }
}
